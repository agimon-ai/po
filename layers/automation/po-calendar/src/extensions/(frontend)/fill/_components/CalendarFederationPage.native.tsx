import { useLocale } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import type { ApiCallInit, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { CalendarIcon, EmptyState, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';

import { CalendarReadError } from '../../../../dataTypes/calendarFederationErrors';
import type { CalendarEvent, CalendarOwner } from '../../../../types/calendar';
import type { CalendarListView, CalendarTargetsView } from '../../../../types/calendarApi';
import { useCalendarRevisions } from '../../../workspaces/sessions/(frontend)/_lib/calendarRevision.native';
import { calendarStyles as s } from '../../../workspaces/sessions/(frontend)/_lib/calendarStyles.native';
import { calendarOwnerClient, useCalendar } from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';
import { CalendarGlobalPage } from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarPanel.native';
import { EventSheetTarget } from '../../../workspaces/sessions/(frontend)/dock/_components/EventSheetView.native';
import { CalendarCancelDialog, CalendarEventDetail } from './CalendarEventDetail.native';
import {
  calendarDisplayEvents,
  calendarPairingPrefix,
  calendarReference,
  calendarSnapshotPrefix,
  loadPersonalCalendar,
  memoryCalendarSnapshots,
  sameCalendarPrincipal,
  type CalendarHost,
  type CalendarPartial,
  type CalendarSnapshotStorage,
} from './calendarFederation';
import { CalendarFederationView } from './CalendarFederation.native';
import { calendarClientForHost } from './nativeCalendarClient.native';

const HTTP_OK = 200;

export interface CalendarNativeHost {
  hostId?: string;
  connectedHosts: readonly CalendarHost[];
}
export interface CalendarScopeChoice {
  id: string;
  name: string;
  federationHostId: string;
  workspaceId: string;
  sessionId?: string;
}
export interface CalendarFederationPageProps {
  host?: CalendarNativeHost;
  /** Pairing transport id to authoritative federation identity. Never infer one from the other. */
  hostIdentity?: Readonly<Record<string, { federationHostId: string; label: string }>>;
  availableWorkspaces?: readonly CalendarScopeChoice[];
  availableSessions?: readonly CalendarScopeChoice[];
  snapshotStorage?: CalendarSnapshotStorage;
  now?: () => number;
  /** The shell pushes a route and passes detailEventId back to render that route. */
  onPushDetail?: (reference: string) => void;
  detailEventId?: string;
  onCloseDetail?: () => void;
}

type Principal = NonNullable<CalendarHost['person']>;
type AdmittedHost = CalendarHost & { transportHostId: string };

/**
 * Who a combined calendar is for. The open computer's account when it has one; from an unlinked
 * computer, the phone's account when every linked computer shares one. Unlinked computers join that
 * account's calendar, or each other's when the phone holds several accounts.
 */
export function calendarAudience(props: Pick<CalendarFederationPageProps, 'host' | 'hostIdentity'>) {
  const connected = props.host?.connectedHosts ?? [];
  const people = [
    ...new Map(
      connected.flatMap((host) => (host.person ? [[JSON.stringify(host.person), host.person] as const] : [])),
    ).values(),
  ];
  const own = connected.find((host) => host.hostId === props.host?.hostId)?.person;
  const principal = own ?? (people.length === 1 ? people[0] : undefined);
  const unlinked = connected.filter((host) => !host.person && !props.hostIdentity?.[host.hostId]).length;
  return {
    principal,
    admitUnlinked: !own || people.length === 1,
    // Old shells send no federation mapping; one unlinked computer keeps its single-host calendar.
    combined: !!props.hostIdentity && (principal !== undefined || unlinked > 0),
  };
}

export function CalendarFederationPage(props: WebPluginSlotProps & CalendarFederationPageProps) {
  const audience = calendarAudience(props);
  const principal = audience.principal;
  const previousPrincipal = useRef<CalendarHost['person']>(undefined);
  const principalKey = JSON.stringify(principal);
  useEffect(() => {
    if (previousPrincipal.current && !sameCalendarPrincipal(previousPrincipal.current, principal))
      props.snapshotStorage?.remove(calendarSnapshotPrefix(previousPrincipal.current));
    previousPrincipal.current = principal;
  }, [principalKey, principal, props.snapshotStorage]);
  if (!audience.combined) return <CalendarGlobalPage {...props} />;
  return <PersonalCalendar key={principalKey} {...props} audience={audience} />;
}

/** The combined calendar the page and the Home card share: one join, one set of included computers. */
export function usePersonalCalendar(
  props: CalendarFederationPageProps,
  audience: ReturnType<typeof calendarAudience>,
  view: { hostFilter?: string; scope?: string; choice?: CalendarScopeChoice; createHost?: string } = {},
) {
  const { hostFilter = '', scope = 'Everything', choice, createHost } = view;
  const principalKey = JSON.stringify(audience.principal);
  const principal = useMemo(
    () => (principalKey === undefined ? undefined : (JSON.parse(principalKey) as Principal | undefined)),
    [principalKey],
  );
  const [memory] = useState(memoryCalendarSnapshots);
  const storage = props.snapshotStorage ?? memory;
  const [results, setResults] = useState<CalendarPartial[]>([]);
  const hostsKey = JSON.stringify(audience.combined ? (props.host?.connectedHosts ?? []) : []);
  const mappingKey = JSON.stringify(props.hostIdentity ?? {});
  const { admitUnlinked } = audience;
  const hosts = useMemo(
    () =>
      (JSON.parse(hostsKey) as CalendarHost[]).flatMap((host): AdmittedHost[] => {
        const identity = (JSON.parse(mappingKey) as NonNullable<CalendarFederationPageProps['hostIdentity']>)[
          host.hostId
        ];
        if (identity)
          return sameCalendarPrincipal(host.person, principal)
            ? [{ ...host, hostId: identity.federationHostId, label: identity.label, transportHostId: host.hostId }]
            : [];
        // A computer on an account but outside the federation stays out, as it always has.
        return !host.person && admitUnlinked ? [{ ...host, unlinked: true, transportHostId: host.hostId }] : [];
      }),
    [hostsKey, mappingKey, principal, admitUnlinked],
  );
  const bridge = useMemo(() => {
    // One flag per bridge: a new context or unmount marks it dead, so late responses never land.
    const live = { current: true };
    const clients = new Map(hosts.map((host) => [host.hostId, calendarClientForHost(host.transportHostId)]));
    const base = [...clients.values()][0];
    if (!base) return undefined;
    const records = new Map<string, CalendarEvent>();
    const readable = new Set<string>();
    const selectedHosts = hosts.filter(
      (host) =>
        (!hostFilter || host.hostId === hostFilter) &&
        (scope === 'Everything' || host.hostId === choice?.federationHostId),
    );
    const owner: CalendarOwner =
      scope === 'Workspace' && choice
        ? { level: 'workspace', workspaceId: choice.workspaceId }
        : scope === 'Session' && choice?.sessionId
          ? { level: 'session', workspaceId: choice.workspaceId, sessionId: choice.sessionId }
          : { level: 'global' };
    const homeClient = (event: CalendarEvent) => {
      const host = hosts.find((host) => host.hostId === event.homeHostId);
      if (!live.current || !host?.connected || !readable.has(calendarReference(event)))
        throw new Error('Last known events are read-only. Reconnect and reload first.');
      // The home host can manage saved events even when the owner session is no longer live.
      return clients.get(host.hostId)!.host;
    };
    const record = (init?: ApiCallInit) => {
      const event = records.get(String(init?.params?.id ?? ''));
      if (!event) throw new Error('Reload this calendar before changing the event.');
      return event;
    };
    // A filter or scope names one computer; otherwise the person chose where new events go.
    const destination = () => {
      const online = selectedHosts.filter((host) => host.connected);
      return online.length === 1 ? online[0] : (online.find((host) => host.hostId === createHost) ?? online[0]);
    };
    // Which computers offer each workspace or session, so a new event lists only its destination's.
    const targetHosts = new Map<string, Set<string>>();
    const targetData = async (): Promise<CalendarTargetsView> => {
      const workspaces: CalendarTargetsView['workspaces'] = [];
      const sessions: CalendarTargetsView['sessions'] = [];
      targetHosts.clear();
      for (const host of selectedHosts.filter((host) => host.connected)) {
        const result = await calendarOwnerClient(clients.get(host.hostId)!, owner, '').targets();
        if (result.ok) {
          workspaces.push(...result.data.workspaces);
          sessions.push(...result.data.sessions);
          for (const id of [
            ...result.data.workspaces.map((workspace) => workspace.id),
            ...result.data.sessions.map((session) => session.sessionId),
          ])
            targetHosts.set(id, (targetHosts.get(id) ?? new Set()).add(host.hostId));
        }
      }
      return { owner, workspaces, sessions };
    };
    const newEventChoice = (id: string) => {
      const host = destination();
      return !host || (targetHosts.get(id)?.has(host.hostId) ?? true);
    };
    const client = {
      ...base.host,
      targets: Object.assign(
        async () => ({ ok: true as const, status: HTTP_OK, response: new Response(), data: await targetData() }),
        base.host.targets,
      ),
      list: Object.assign(async (init?: ApiCallInit) => {
        const loaded = await loadPersonalCalendar(
          selectedHosts,
          principal,
          async (hostId) => {
            const home = calendarOwnerClient(clients.get(hostId)!, owner, '');
            const events: CalendarEvent[] = [];
            let cursor: string | undefined;
            do {
              const result = await home.list({ query: { ...init?.query, ...(cursor ? { cursor } : {}) } });
              if (!result.ok)
                throw new CalendarReadError({
                  message: result.error || 'This host could not load events.',
                  status: result.status,
                });
              events.push(...result.data.events);
              if (result.data.cursor && result.data.cursor === cursor) throw new Error('Invalid calendar page.');
              cursor = result.data.cursor;
            } while (cursor);
            return events;
          },
          props.now ?? Date.now,
          { storage, context: JSON.stringify([owner, init?.query]), current: () => live.current },
        );
        if (!live.current) throw new Error('Calendar context changed.');
        setResults(loaded);
        records.clear();
        readable.clear();
        for (const result of loaded)
          if (result.status === 'ok') for (const event of result.items) readable.add(calendarReference(event));
        const events = calendarDisplayEvents(loaded, principal).map((event) => {
          const id = calendarReference(event);
          records.set(id, event);
          return { ...event, id };
        });
        const data: CalendarListView = { events, total: events.length, matched: events.length };
        return { ok: true as const, status: HTTP_OK, response: new Response(), data };
      }, base.host.list),
      create: Object.assign(async (init?: ApiCallInit) => {
        const host = destination();
        if (!host) throw new Error('Reconnect a computer before adding an event.');
        return calendarOwnerClient(clients.get(host.hostId)!, owner, '').create(init);
      }, base.host.create),
      update: Object.assign(async (init?: ApiCallInit) => {
        const event = record(init);
        return homeClient(event).update({ ...init, params: { id: event.id } });
      }, base.host.update),
      history: Object.assign(async (init?: ApiCallInit) => {
        const event = record(init);
        return homeClient(event).history({ ...init, params: { id: event.id } });
      }, base.host.history),
    };
    // forEach, not for-of: Hermes gives a loop's const one binding, so every closure saw 'cancel'.
    (['pause', 'resume', 'runNow', 'cancel'] as const).forEach((action) => {
      client[action] = Object.assign(async (init?: ApiCallInit) => {
        const event = record(init);
        return homeClient(event)[action]({ ...init, params: { id: event.id } });
      }, base.host[action]);
    });
    return { api: { ...base, host: client, workspace: () => client, session: () => client }, live, newEventChoice };
  }, [hosts, hostFilter, scope, choice, createHost, principal, storage, props.now]);
  // Page unmount and context changes fence responses, but keep display snapshots for the next visit.
  // The shell's storage port also purges on sign-out, account removal and host enrollment changes.
  useEffect(() => {
    const live = bridge?.live;
    return () => {
      if (live) live.current = false;
    };
  }, [bridge]);
  const previousHosts = useRef(hosts);
  useEffect(() => {
    for (const previous of previousHosts.current)
      if (!hosts.some((host) => host.hostId === previous.hostId))
        storage.remove(
          previous.unlinked
            ? calendarPairingPrefix(previous.hostId)
            : calendarSnapshotPrefix(principal!, previous.hostId),
        );
    previousHosts.current = hosts;
  }, [hosts, storage, principal]);
  const revision = useCalendarRevisions(hosts.map((host) => host.transportHostId));
  return { api: bridge?.api, hosts, results, revision, newEventChoice: bridge?.newEventChoice };
}

function PersonalCalendar(
  props: WebPluginSlotProps & CalendarFederationPageProps & { audience: ReturnType<typeof calendarAudience> },
) {
  const t = useT();
  const [hostFilter, setHostFilter] = useState('');
  const [scope, setScope] = useState('Everything');
  const [choice, setChoice] = useState<CalendarScopeChoice>();
  const [createHost, setCreateHost] = useState<string>();
  const [detail, setDetail] = useState<string>();
  const calendar = usePersonalCalendar(props, props.audience, {
    hostFilter,
    scope,
    ...(choice ? { choice } : {}),
    ...(createHost ? { createHost } : {}),
  });
  if (!calendar.api)
    return (
      <EmptyState
        size="page"
        icon={<CalendarIcon size={24} />}
        title={t('calendar.ui.noComputersConnected', 'No computers connected')}
        description={t(
          'calendar.ui.calendarEventsAppearHereWhenAComputerOnYourAccountIsConnected',
          'Calendar events appear here when a computer on your account is connected.',
        )}
      />
    );
  // Scope choices only come from computers in this calendar.
  const included = (choices?: readonly CalendarScopeChoice[]) =>
    choices?.filter((item) => calendar.hosts.some((host) => host.hostId === item.federationHostId));
  return (
    <PersonalCalendarView
      {...props}
      availableWorkspaces={included(props.availableWorkspaces)}
      availableSessions={included(props.availableSessions)}
      bridge={calendar.api}
      revision={calendar.revision}
      hosts={calendar.hosts}
      results={calendar.results}
      scope={scope}
      choice={choice}
      hostFilter={hostFilter}
      setHostFilter={setHostFilter}
      createHost={createHost}
      setCreateHost={setCreateHost}
      setChoice={setChoice}
      setScope={setScope}
      detail={detail}
      setDetail={setDetail}
      {...(calendar.newEventChoice ? { newEventChoice: calendar.newEventChoice } : {})}
    />
  );
}

function PersonalCalendarView(
  props: WebPluginSlotProps &
    CalendarFederationPageProps & {
      bridge: ReturnType<typeof calendarClientForHost>;
      revision: number;
      hosts: CalendarHost[];
      results: CalendarPartial[];
      scope: string;
      choice?: CalendarScopeChoice;
      hostFilter: string;
      setHostFilter: (id: string) => void;
      createHost?: string;
      setCreateHost: (id: string) => void;
      setChoice: (value?: CalendarScopeChoice) => void;
      setScope: (value: string) => void;
      detail?: string;
      setDetail: (value?: string) => void;
      /** Whether a workspace or session belongs to the computer new events go to. */
      newEventChoice?: (id: string) => boolean;
    },
) {
  const locale = useLocale();
  const t = useT();
  const model = useCalendar(
    props.bridge,
    props.choice?.id ?? '',
    { locale, t },
    'page',
    undefined,
    { status: 'open' },
    props.revision,
    undefined,
    undefined,
    props.now,
    true,
  );
  const reference = props.detailEventId ?? props.detail;
  const selected = model.events.find((event) => event.id === reference);
  const original = selected ? { ...selected, id: selected.id.slice(selected.homeHostId.length + 1) } : undefined;
  const readOnly =
    !selected ||
    !props.results.some(
      (result) => result.status === 'ok' && result.items.some((item) => calendarReference(item) === reference),
    );
  const historyReference = useRef<string | undefined>(undefined);
  useEffect(() => {
    // An action reloads the list and drops the history it read, so read it again once the event is back.
    if (readOnly) historyReference.current = undefined;
    if (!reference || readOnly || reference === historyReference.current) return;
    historyReference.current = reference;
    model.actions.event('history', reference);
  }, [reference, readOnly, model.actions]);
  // A repository open on both computers is listed once; a new event offers only its destination's targets.
  const choices = model.editor?.choices.filter(
    (choice, index, all) =>
      all.findIndex((other) => other.id === choice.id) === index &&
      (model.editing !== 'new' || !props.newEventChoice || props.newEventChoice(choice.id)),
  );
  const cancelling = model.cancelling;
  const cancel = cancelling ? (
    <CalendarCancelDialog
      title={cancelling.title}
      paused={cancelling.status === 'paused'}
      busy={model.busy}
      onConfirm={() => model.actions.event('confirmCancel', cancelling.id)}
      onPause={() => {
        model.actions.event('pause', cancelling.id);
        model.dismissCancel();
      }}
      onDismiss={model.dismissCancel}
    />
  ) : null;
  const editor = model.editor ? (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !model.busy) model.editor?.close();
      }}
    >
      <SheetContent keep>
        <EventSheetTarget
          fixture={model.data}
          editor={{ ...model.editor, choices: choices ?? [] }}
          edit={model.editing !== 'new'}
        />
      </SheetContent>
    </Sheet>
  ) : null;
  const open = (id: string) => {
    props.setDetail(id);
    props.onPushDetail?.(id);
  };
  if (reference && original)
    return (
      <View style={{ flex: 1 }}>
        <CalendarEventDetail
          event={original}
          hostLabel={props.hosts.find((host) => host.hostId === original.homeHostId)?.label ?? original.homeHostId}
          readOnly={readOnly}
          history={
            model.history?.event.id === reference
              ? { occurrences: model.history.items, cursor: model.history.cursor }
              : undefined
          }
          busy={model.busy}
          error={model.error}
          onMoreHistory={model.moreHistory}
          {...(props.onPushDetail
            ? {}
            : {
                onBack: () => {
                  props.setDetail(undefined);
                  model.closeHistory();
                  props.onCloseDetail?.();
                },
              })}
          {...(!readOnly && props.openSession ? { onOpenRun: props.openSession } : {})}
          onAction={(action) => {
            if (!readOnly) model.actions.event(action, reference);
          }}
          onAsk={
            !readOnly && props.openSession
              ? async (request) => {
                  const id = await model.ask(reference, request);
                  props.openSession?.(id);
                }
              : undefined
          }
        >
          {editor}
          {cancel}
        </CalendarEventDetail>
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      <CalendarFederationView
        hosts={props.hosts}
        results={props.results}
        events={model.events.map((event) => ({ ...event, id: event.id.slice(event.homeHostId.length + 1) }))}
        data={model.data}
        loading={model.state === 'loading'}
        onOpenEvent={open}
        onRetry={() => model.actions.retry()}
        actions={model.actions}
        options={{
          scope: props.scope,
          workspace: props.scope === 'Workspace' ? (props.choice?.name ?? model.data.workspace) : model.data.workspace,
          session: props.scope === 'Session' ? (props.choice?.name ?? model.data.session) : model.data.session,
          timezone: model.data.timezone,
          hosts: props.hosts.map((host) => ({ id: host.hostId, label: host.label, connected: host.connected })),
          selectedHost: props.hostFilter,
          createHost: props.createHost,
          selectedChoice: props.choice?.id,
          workspaces: (props.availableWorkspaces ?? []).map((choice) => ({
            id: choice.id,
            label: choice.name,
            description: props.hosts.find((host) => host.hostId === choice.federationHostId)?.label,
          })),
          sessions: (props.availableSessions ?? []).map((choice) => ({
            id: choice.id,
            label: choice.name,
            description: props.hosts.find((host) => host.hostId === choice.federationHostId)?.label,
          })),
          onScope: (value, id) => {
            const choice = (value === 'Workspace' ? props.availableWorkspaces : props.availableSessions)?.find(
              (item) => item.id === id,
            );
            if (value !== 'Everything' && !choice) return;
            props.setChoice(choice);
            props.setScope(value);
            if (choice) props.setHostFilter(choice.federationHostId);
            model.actions.scope(value);
          },
          onHost: (hostId) => {
            props.setHostFilter(hostId);
            if (props.scope !== 'Everything' && hostId !== props.choice?.federationHostId) {
              props.setChoice(undefined);
              props.setScope('Everything');
              model.actions.scope('Everything');
            }
          },
          onCreateHost: props.setCreateHost,
        }}
      />
      {model.state === 'error' || model.state === 'denied' ? (
        <EmptyState
          tone="error"
          size="compact"
          title={t('calendar.ui.calendarCouldNotLoad', 'Calendar could not load.')}
          action={{ label: t('calendar.ui.tryAgain', 'Try again'), onAction: () => model.actions.retry() }}
        />
      ) : model.error ? (
        <Text accessibilityRole="alert" style={s.red}>
          {model.error}
        </Text>
      ) : null}
      {editor}
      {cancel}
    </View>
  );
}
