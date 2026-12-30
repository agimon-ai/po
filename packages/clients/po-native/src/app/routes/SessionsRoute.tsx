import { t, type NativeTemplateSessionsActions, type NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import type { WebPluginNewSessionContext } from '@agimon-ai/po-core/web';
import {
  Button,
  ComputerRow,
  InfoStrip,
  fontOf,
  PlusIcon,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBody,
} from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  type CloudSessionPreview,
  applySessionRemoved,
  applySessionUpsert,
  sessionMoveTarget,
  applyWorkspaceRemoved,
  applyWorkspaceUpsert,
  renameSession,
  waitForSession,
  sessionsStore,
  workspacesStore,
  UPDATE_REQUIRED_REASON,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  hostSlotFills,
  assistantCoordinatorBlocked,
  sessionSetupActionFor,
} from '@agimon-ai/po-web-dashboard/core';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  CoordinatorProfileSheet,
  NewSessionSheet,
  type NewSessionTarget,
  ResumeSheet,
} from '../../components/SessionSheets';
import { SessionListScreen } from '../../screens/SessionListScreen';
import { accountGeneration } from '../../services/accountClient';
import { apiTransportForHost } from '../../services/apiTransport';
import { type CloudHostRecord, isCloudHost } from '../../services/cloudHosts';
import { currentSession, hostDisplayName } from '../../services/deviceTrust';
import {
  addCoordinator,
  admitWorkspace,
  admitDeclaredWorkspaces,
  discoverWorkspaces,
  createGeneralSession,
  createWorkspaceSession,
  deleteSessionGroup,
  listDirectory,
  refreshHostSessions,
  removeWorkspace,
  renameSessionGroup,
  requestWithStepUp,
  restartSession,
  moveSession,
  type ResumeSource,
  searchDirectories,
  setSessionGroups,
  stopSession,
} from '../../services/hostActions';
import { whenConnected } from '../../services/sessionRuntime';
import { addCloudCoordinator, createCloudSession, deleteCloudSession, previewCloudSession } from '../cloudRuntime';
import { canRequest, type HostRuntimeState } from '../hostRuntimes';
import { messageOf } from '../messageOf';
import { bundledNativeTemplateScreen, NativeTemplateBoundary, useNativeTemplateScreen } from '../nativeTemplate';
import { otherWorkspacesOpenStore, setOtherWorkspacesOpen } from '../otherWorkspaces';
import { useRailWorkspaces } from '../railWorkspaces';
import {
  hydrateNativeSessionPins,
  nativeSessionPinsStore,
  pinnedIdsForNativeState,
  pruneDeletedNativeSessionPin,
  resolveNativePinScope,
  setNativeSessionPin,
} from '../sessionPins';
import { SessionSharingRoute, type SharingTarget } from '../SessionSharingRoute';
import { sessionViewStore, setSessionView } from '../sessionView';
import {
  hostOwnershipPending,
  notYetVisible,
  pluginCompatibilityNotices,
  useOpenSession,
  useOpenWorkspace,
} from './shared';
import type { Routes } from './types';

/** The Sessions tab: the title's action belongs to whichever list is showing, so it lives here. */
/**
 * Shows a session change at once. If the computer refuses it, the previous summary comes back, unless a
 * newer one from the computer has already replaced the change.
 */
async function withSummaryChange<R>(
  sessionId: string,
  change: Partial<NonNullable<(typeof sessionsStore.state.byId)[string]>['summary']>,
  request: () => Promise<R>,
  failed: (result: R) => boolean,
): Promise<R> {
  const previous = sessionsStore.state.byId[sessionId]?.summary;
  if (previous) applySessionUpsert({ session: { ...previous, ...change } });
  const shown = sessionsStore.state.byId[sessionId]?.summary;
  const restore = () => {
    if (previous && sessionsStore.state.byId[sessionId]?.summary === shown) applySessionUpsert({ session: previous });
  };
  try {
    const result = await request();
    if (failed(result)) restore();
    return result;
  } catch (error) {
    restore();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

export function SessionsRoute({
  sessions,
  hosts,
  connections,
  setHeaderAction,
  allowGlobalActions,
  hostStates,
  multi,
}: Pick<React.ComponentProps<typeof SessionListScreen>, 'sessions' | 'hosts' | 'connections'> & {
  setHeaderAction: (action: ReactNode) => void;
  allowGlobalActions: boolean;
  hostStates: readonly HostRuntimeState[];
  multi: boolean;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const onOpen = useOpenSession();
  const openWorkspace = useOpenWorkspace();
  // All hosts share the phone's list; an explicitly scoped host keeps its own template.
  const TemplateSessions = useNativeTemplateScreen(
    'sessions',
    multi && hostStates.length !== 1,
    hostStates.length === 1 ? hostStates[0]?.host.id : undefined,
  );
  const BundledSessions = bundledNativeTemplateScreen('sessions');
  const pinState = useStore(nativeSessionPinsStore, (state) => state);
  const pinnedSessionIds = useMemo(() => pinnedIdsForNativeState(pinState), [pinState]);
  const pinnedIdSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);
  const accountGen = useStore(accountGeneration);
  const cloudPinScope = useMemo(() => {
    const cloud = hostStates.find((entry) => isCloudHost(entry.host))?.host as CloudHostRecord | undefined;
    return cloud ? `cloud|${cloud.person.issuer}|${cloud.person.subject}|${cloud.networkId}` : '';
  }, [hostStates]);
  useEffect(() => {
    if (cloudPinScope) {
      void hydrateNativeSessionPins(cloudPinScope);
      return;
    }
    let stale = false;
    void resolveNativePinScope([]).then((scopeKey) => {
      if (!stale) void hydrateNativeSessionPins(scopeKey);
    });
    return () => {
      stale = true;
    };
  }, [cloudPinScope, accountGen]);
  const workspaces = useRailWorkspaces(hostStates, pinnedIdSet);
  // Every session is unreachable until the app updates; said here so it shows even with no session to open.
  const updateRequired = useStore(sessionsStore, (state) => state.updateRequired);
  const otherWorkspacesOpen = useStore(otherWorkspacesOpenStore, (open) => open);
  const sessionView = useStore(sessionViewStore, (view) => view);
  const [newSession, setNewSession] = useState<NewSessionTarget | null>(null);
  const creations = useRef(new WeakMap<NewSessionTarget, { pending: boolean; sessionId?: string }>());
  const [sharing, setSharing] = useState<SharingTarget | null>(null);
  const [choosingGeneralHost, setChoosingGeneralHost] = useState(false);
  const [resume, setResume] = useState<ResumeSource | null>(null);
  const [coordinatorTarget, setCoordinatorTarget] = useState<{
    hostId: string;
    workspaceId?: string;
    owner: string;
  } | null>(null);

  /**
   * Opens a session the hub has just been asked to start, once it is listed. A host answers with its
   * local id; `owner` is any key of the owning host (workspace or session) so the id gets qualified.
   */
  const openWhenListed = useCallback(
    async (owner: string, localId: string): Promise<string | undefined> => {
      const hostId = splitHostId(owner)?.hostId;
      const sessionId = hostId === undefined ? localId : qualifyHostId(hostId, localId);
      const ownerConnected =
        hostId === undefined
          ? allowGlobalActions
          : hostStates.some(({ host, status }) => host.id === hostId && status === 'connected');
      if (ownerConnected && !(await waitForSession(sessionId))) return notYetVisible();
      setNewSession(null);
      setResume(null);
      onOpen(sessionId);
      return undefined;
    },
    [allowGlobalActions, hostStates, onOpen],
  );

  const canMutate = (id: string) => {
    const owner = splitHostId(id)?.hostId;
    return owner === undefined
      ? allowGlobalActions
      : hostStates.some(({ host, status }) => host.id === owner && status === 'connected');
  };
  const canRequestFor = (id: string) => {
    const owner = splitHostId(id)?.hostId;
    return owner === undefined
      ? allowGlobalActions
      : hostStates.some((entry) => entry.host.id === owner && canRequest(entry));
  };
  const unavailable = {
    error: t('native.app.computerUnavailable', 'This computer is unavailable. Last known sessions are read-only.'),
  };
  /** A Po Cloud host answers over cookie-admitted HTTP, not the sealed hub routes. */
  const cloudHostFor = (id: string): CloudHostRecord | undefined => {
    const owner = splitHostId(id)?.hostId;
    const host = hostStates.find((entry) => entry.host.id === owner)?.host;
    return host && isCloudHost(host) ? host : undefined;
  };
  const actionHostId = allowGlobalActions ? currentSession()?.hostId : undefined;
  /** Opens the add-assistant sheet. A Po Cloud host offers no profile choice yet, so it still adds its coordinator directly. */
  const createCoordinator = async (workspaceId?: string, explicitHostId?: string) => {
    const workspaceHostId = workspaceId === undefined ? undefined : splitHostId(workspaceId)?.hostId;
    if (workspaceHostId && explicitHostId && workspaceHostId !== explicitHostId)
      return { error: t('native.app.workspaceElsewhere', 'The workspace belongs to another computer.') };
    const hostId =
      workspaceHostId ??
      explicitHostId ??
      actionHostId ??
      (hostStates.length === 1 ? hostStates[0]?.host.id : undefined);
    if (!hostId) return { error: hostOwnershipPending() };
    const owner = workspaceId ?? qualifyHostId(hostId, 'home');
    if (!canMutate(owner)) return unavailable;
    const cloud = cloudHostFor(owner);
    if (!cloud) {
      setCoordinatorTarget({ hostId, workspaceId, owner });
      return undefined;
    }
    // ponytail: Po Cloud assistants are always coordinators until its routes accept a profile.
    const result = await addCloudCoordinator(cloud, workspaceId);
    if ('error' in result) return result;
    const error = await openWhenListed(owner, result.sessionId);
    return error === undefined ? undefined : { error };
  };
  const hostPresentation = useMemo<NativeTemplateSessionsProps['hostPresentation']>(
    () => ({
      hostForId: Object.fromEntries(
        workspaces
          .flatMap((workspace) => [workspace.id, ...workspace.sessions.map(({ id }) => id)])
          .flatMap((id) => {
            const owner = splitHostId(id)?.hostId;
            return owner === undefined ? [] : [[id, owner]];
          }),
      ),
      hosts: hostStates.map((entry) => {
        const { host, status } = entry;
        const ready = canRequest(entry);
        return {
          id: host.id,
          label: hostDisplayName(host),
          status,
          ready,
          stalled: entry.feedStalled === true,
          onRetry: connections?.find(({ id }) => id === host.id)?.onRetry ?? (() => undefined),
          createGeneralSession: () => {
            if (hostStates.some((candidate) => candidate.host.id === host.id && canRequest(candidate)))
              setNewSession({ hostId: host.id });
          },
          createCoordinator: () => createCoordinator(undefined, host.id),
          addWorkspaceActions: {
            async addWorkspace({ name, path, instructions }) {
              // Explicit ownership, independent of the display filter and the implicit current host.
              if (!hostStates.some((candidate) => candidate.host.id === host.id && canRequest(candidate)))
                return unavailable;
              const result = await admitWorkspace(
                {
                  ...(path ? { root: path } : {}),
                  ...(name ? { name } : {}),
                  ...(instructions === undefined ? {} : { instructions }),
                },
                host.id,
              );
              if (!('id' in result)) return result;
              applyWorkspaceUpsert({ workspace: result }, host.id);
              return undefined;
            },
            discoverWorkspaces: (path) => (ready ? discoverWorkspaces(path, host.id) : Promise.resolve(unavailable)),
            async addDeclaredWorkspaces(input) {
              if (!hostStates.some((candidate) => candidate.host.id === host.id && canRequest(candidate)))
                return { results: input.names.map((name) => ({ name, error: unavailable.error })) };
              const { results } = await admitDeclaredWorkspaces(input, host.id);
              return {
                results: results.map(({ name, workspace, error }) => {
                  if (workspace) applyWorkspaceUpsert({ workspace }, host.id);
                  return { name, ...(workspace ? { workspaceId: workspace.id } : { error }) };
                }),
              };
            },
            searchDirectories: (query) => (ready ? searchDirectories(query, host.id) : Promise.resolve([])),
            listDirectory: (path) => (ready ? listDirectory(path, host.id) : Promise.resolve(unavailable)),
          },
        };
      }),
    }),
    [workspaces, hostStates, connections, actionHostId, openWhenListed],
  );

  const sharingAvailable =
    sharing !== null &&
    canMutate(sharing.sessionId) &&
    hostStates.some(({ host, status }) => host.id === sharing.hostId && status === 'connected');
  useEffect(() => {
    if (sharing && !sharingAvailable) setSharing(null);
  }, [sharing, sharingAvailable]);
  const actions: NativeTemplateSessionsActions = {
    openSession: onOpen,
    openSessionSharing(sessionId) {
      if (!canMutate(sessionId)) return;
      const summary = sessionsStore.state.byId[sessionId]?.summary;
      const hostId = splitHostId(sessionId)?.hostId ?? actionHostId;
      if (!summary?.workspaceId || !hostId) {
        Alert.alert(
          t('native.app.sharingUnavailable', 'Sharing unavailable'),
          t('native.app.sharingUnavailable.message', 'This session has no workspace or connected computer.'),
        );
        return;
      }
      const host = hostStates.find((entry) => entry.host.id === hostId)?.host;
      setSharing({
        sessionId,
        workspaceId: summary.workspaceId,
        hostId,
        name: summary.name || t('native.app.untitled', 'Untitled'),
        hostName: host?.displayName ?? t('native.app.thisComputer', 'This computer'),
      });
    },
    renameSession(sessionId, name) {
      if (!canMutate(sessionId)) return;
      const trimmed = name.trim();
      if (trimmed === '' || trimmed === sessionsStore.state.byId[sessionId]?.summary.name) return;
      // ponytail: names travel over the session protocol, which only the open session holds, as in
      // the cockpit. Renaming another session needs a hub route; until then it is a no-op there.
      // The open session's protocol carries the rename; the list shows the new name as soon as it is sent.
      if (whenConnected(sessionId, () => renameSession(trimmed, sessionId))) {
        const summary = sessionsStore.state.byId[sessionId]?.summary;
        if (summary) applySessionUpsert({ session: { ...summary, name: trimmed } });
      }
    },
    async moveSession(sessionId, workspaceId) {
      if (!canMutate(sessionId) || !canMutate(workspaceId)) return unavailable;
      const summary = sessionsStore.state.byId[sessionId]?.summary;
      const target = summary
        ? sessionMoveTarget(summary, workspacesStore.state.byId, workspacesStore.state.order)
        : undefined;
      if (!target || target.blocked || !target.destinations.some((workspace) => workspace.id === workspaceId))
        return { error: t('native.app.moveBlocked', 'This session cannot move to that workspace now.') };
      const result = await moveSession(sessionId, workspaceId);
      if ('error' in result) return result;
      if (result.session) applySessionUpsert({ session: result.session }, splitHostId(sessionId)?.hostId);
      // SessionRuntime rebinds the restarted reference; the hub upsert retains the qualified ID.
      return undefined;
    },
    restartSession(sessionId) {
      if (!canMutate(sessionId)) return;
      void restartSession(sessionId).then((result) => {
        if (result && 'error' in result) Alert.alert(t('native.app.restartFailed', 'Restart failed'), result.error);
      });
    },
    async removeSession(sessionId) {
      if (!canMutate(sessionId)) return unavailable;
      const cloud = cloudHostFor(sessionId);
      // The card leaves at once and comes back only if the computer refuses. Both requests find the
      // session's workspace in the list, so they start before the card leaves it.
      const previous = sessionsStore.state.byId[sessionId]?.summary;
      const pending = cloud ? deleteCloudSession(cloud, sessionId) : stopSession(sessionId);
      applySessionRemoved({ sessionId });
      const result = await pending.catch((error: unknown) => ({
        error: error instanceof Error ? error.message : t('native.app.removeFailed', 'Could not remove the session.'),
      }));
      if (result !== undefined && previous && sessionsStore.state.byId[sessionId] === undefined)
        applySessionUpsert({ session: previous });
      if (result === undefined) void pruneDeletedNativeSessionPin(nativeSessionPinsStore.state.scopeKey, sessionId);
      return result;
    },
    setSessionPinned(sessionId, pinned) {
      return setNativeSessionPin(nativeSessionPinsStore.state.scopeKey, sessionId, pinned);
    },
    resumeSession(sessionId) {
      if (!canMutate(sessionId)) return;
      setResume({ sessionId });
    },
    createSession(workspaceId) {
      if (!canMutate(workspaceId)) return;
      const workspace = workspaces.find((entry) => entry.id === workspaceId);
      if (workspace?.kind === 'session') {
        const hostId = splitHostId(workspaceId)?.hostId ?? actionHostId;
        if (hostId) setNewSession({ hostId });
      } else if (workspace) setNewSession({ workspaceId, workspaceRoot: workspace.root });
    },
    createGeneralSession() {
      const hostId = actionHostId ?? (hostStates.length === 1 ? hostStates[0]?.host.id : undefined);
      if (hostId && hostStates.some((entry) => entry.host.id === hostId && canRequest(entry)))
        setNewSession({ hostId });
    },
    addCoordinator: createCoordinator,
    resumeInWorkspace(workspaceId) {
      if (!canMutate(workspaceId)) return;
      setResume({ workspaceId });
    },
    async deleteWorkspace(workspaceId) {
      if (!canMutate(workspaceId)) return unavailable;
      const result = await removeWorkspace(workspaceId);
      if (result !== undefined) {
        const target = splitHostId(workspaceId);
        const host = hostStates.find(({ host }) => host.id === target?.hostId);
        if (
          target &&
          host &&
          result.error === 'Clear this workspace’s repository coordination approval before removing it.'
        ) {
          const hostName = hostDisplayName(host.host);
          Alert.alert(
            t('native.orgChart.removalBlockedTitle', 'Workspace removal blocked'),
            t(
              'native.orgChart.removalBlocked',
              'This workspace cannot be removed while it has a saved repository approval. Clearing approval does not remove the workspace.',
            ),
            [
              { text: t('native.orgChart.cancel', 'Cancel'), style: 'cancel' },
              {
                text: t('native.orgChart.reviewOnHost', 'Review on {hostName}', { hostName }),
                onPress: () =>
                  navigation.push('OrgChart', {
                    host: target.hostId,
                    workspace: target.localId,
                    review: target.localId,
                  }),
              },
            ],
          );
        }
        return result;
      }
      applyWorkspaceRemoved({ workspaceId });
      return undefined;
    },
    async addWorkspace({ name, path, instructions }) {
      if (actionHostId === undefined) return { error: hostOwnershipPending() };
      const hostId = actionHostId;
      const result = await admitWorkspace(
        {
          ...(path ? { root: path } : {}),
          ...(name ? { name } : {}),
          ...(instructions === undefined ? {} : { instructions }),
        },
        hostId,
      );
      // A summary can carry its own `error`, so success is told apart by its id.
      if (!('id' in result)) return result;
      applyWorkspaceUpsert({ workspace: result }, hostId);
      return undefined;
    },
    discoverWorkspaces: (path) =>
      actionHostId !== undefined
        ? discoverWorkspaces(path, actionHostId)
        : Promise.resolve({ error: hostOwnershipPending() }),
    async addDeclaredWorkspaces(input) {
      if (actionHostId === undefined)
        return { results: input.names.map((name) => ({ name, error: hostOwnershipPending() })) };
      const hostId = actionHostId;
      const { results } = await admitDeclaredWorkspaces(input, hostId);
      return {
        results: results.map(({ name, workspace, error }) => {
          if (workspace) applyWorkspaceUpsert({ workspace }, hostId);
          return { name, ...(workspace ? { workspaceId: workspace.id } : { error }) };
        }),
      };
    },
    searchDirectories: (query) =>
      actionHostId !== undefined ? searchDirectories(query, actionHostId) : Promise.resolve([]),
    listDirectory: (path) =>
      actionHostId !== undefined
        ? listDirectory(path, actionHostId)
        : Promise.resolve({ error: hostOwnershipPending() }),
    setSessionGroups: (id, groups) =>
      canMutate(id)
        ? withSummaryChange(
            id,
            { groups: [...groups] },
            () => setSessionGroups(id, groups),
            (result) => result !== undefined,
          )
        : Promise.resolve(unavailable),
    renameGroup: (from, to, hostId) => {
      if (hostId !== undefined) {
        if (!hostStates.some((entry) => entry.host.id === hostId && entry.status === 'connected')) {
          return Promise.resolve({ error: unavailable.error, kind: 'unreachable' });
        }
        return renameSessionGroup(from, to, hostId);
      }
      if (hostStates.length <= 1 && allowGlobalActions) return renameSessionGroup(from, to);
      return Promise.resolve({ error: hostOwnershipPending(), kind: 'validation' });
    },
    deleteGroup: (name, hostId) => {
      if (hostId !== undefined) {
        if (!hostStates.some((entry) => entry.host.id === hostId && entry.status === 'connected')) {
          return Promise.resolve({ error: unavailable.error, kind: 'unreachable' });
        }
        return deleteSessionGroup(name, hostId);
      }
      if (hostStates.length <= 1 && allowGlobalActions) return deleteSessionGroup(name);
      return Promise.resolve({ error: hostOwnershipPending(), kind: 'validation' });
    },
    refreshHostSessions: async (hostId) => {
      if (hostId !== undefined) {
        if (!hostStates.some((entry) => entry.host.id === hostId && entry.status === 'connected')) {
          return unavailable;
        }
        const result = await refreshHostSessions(hostId);
        return 'error' in result ? { error: result.error } : undefined;
      }
      if (hostStates.length <= 1 && allowGlobalActions) {
        const result = await refreshHostSessions();
        return 'error' in result ? { error: result.error } : undefined;
      }
      return { error: hostOwnershipPending() };
    },
    async removePendingSetup(sessionId, setupId) {
      if (!canMutate(sessionId)) return unavailable;
      const summary = sessionsStore.state.byId[sessionId]?.summary;
      if (summary?.workspaceId === undefined)
        return { error: t('native.app.noWorkspace', 'This session belongs to no workspace.') };
      const setup = summary.pendingSetups?.find((entry) => entry.id === setupId);
      // The package that reserved the setup owns its route; the owning computer's registry and transport carry it.
      const owner = splitHostId(sessionId)?.hostId;
      const fills =
        owner === undefined
          ? hostSlotFills(HOST_SLOTS.sessionSetupActions)
          : webPluginRegistryForHost(owner).hostSlotFills(HOST_SLOTS.sessionSetupActions);
      const action =
        setup === undefined
          ? undefined
          : sessionSetupActionFor(
              fills.map((fill) => fill.data),
              setup,
            );
      if (action === undefined)
        return { error: t('native.app.setupNoRemover', 'No installed package can remove this setup.') };
      return action.remove(
        { workspaceId: summary.workspaceId, sessionId, setupId },
        owner === undefined ? requestWithStepUp : apiTransportForHost(owner),
      );
    },
  };

  const targetOwner = (target: NewSessionTarget) =>
    'hostId' in target ? qualifyHostId(target.hostId, 'general') : target.workspaceId;
  const newSessionContext = (target: NewSessionTarget, preview?: CloudSessionPreview): WebPluginNewSessionContext => {
    const owner = targetOwner(target);
    const hostId = splitHostId(owner)?.hostId;
    return {
      workspaceId: 'workspaceId' in target ? target.workspaceId : '',
      workspaceRoot: 'workspaceRoot' in target ? target.workspaceRoot : '',
      close: () => {
        if (!creations.current.get(target)?.pending) setNewSession(null);
      },
      async createPlain(name) {
        if (!('hostId' in target ? canRequestFor(owner) : canMutate(owner))) return unavailable.error;
        const creation = creations.current.get(target) ?? { pending: false };
        creations.current.set(target, creation);
        if (creation.pending) return t('native.app.creationPending', 'Session creation is already pending.');
        creation.pending = true;
        try {
          const cloud = cloudHostFor(owner);
          if (creation.sessionId === undefined && cloud) {
            if (!cloud.computer && !preview)
              return t('native.cloud.previewRequired', 'Review the profile and audience first.');
            const result = await createCloudSession(cloud, {
              ...(preview ? { preview } : {}),
              ...('workspaceId' in target ? { workspaceId: target.workspaceId } : {}),
              ...(name?.trim() ? { name: name.trim() } : {}),
            });
            if ('error' in result) return result.error;
            creation.sessionId = result.sessionId;
          } else if (creation.sessionId === undefined) {
            const result =
              'hostId' in target
                ? await createGeneralSession(target.hostId, name?.trim() || undefined)
                : await createWorkspaceSession(target.workspaceId, name?.trim() || undefined);
            if ('error' in result) return result.error;
            creation.sessionId = result.sessionId;
            if ('workspace' in result && result.workspace)
              applyWorkspaceUpsert({ workspace: result.workspace }, hostId);
            if (result.session) applySessionUpsert({ session: result.session }, hostId);
          }
          return await openWhenListed(owner, creation.sessionId);
        } catch (error) {
          return messageOf(error, t('native.app.openFailed', 'The session could not be opened. Try again.'));
        } finally {
          creation.pending = false;
        }
      },
      openCreated: (sessionId) => openWhenListed(owner, sessionId),
      requestWithStepUp: (input, init) =>
        ('hostId' in target ? canRequestFor(owner) : canMutate(owner))
          ? hostId
            ? apiTransportForHost(hostId)(input, init)
            : requestWithStepUp(input, init)
          : Promise.resolve(Response.json({ error: hostOwnershipPending() }, { status: 409 })),
    };
  };

  const creationHost = newSession && cloudHostFor(targetOwner(newSession));
  const beginFallbackSession = useCallback(() => {
    if (hostStates.length === 1) {
      if (canRequest(hostStates[0]!)) setNewSession({ hostId: hostStates[0]!.host.id });
    } else setChoosingGeneralHost(true);
  }, [hostStates]);
  useEffect(() => {
    if (TemplateSessions !== undefined) return;
    setHeaderAction(
      <Button
        variant="ghost"
        size="icon"
        accessibilityLabel={t('native.app.newSession', 'New session')}
        onPress={beginFallbackSession}
        disabled={hostStates.length === 0 || (hostStates.length === 1 && !canRequest(hostStates[0]!))}
      >
        <PlusIcon size={18} color="dim" />
      </Button>,
    );
    return () => setHeaderAction(null);
  }, [TemplateSessions, setHeaderAction, beginFallbackSession, hostStates]);
  const notices = pluginCompatibilityNotices(hostStates);
  // The template draws these notices itself; only the bare list needs the app to draw them.
  const bareList = (
    <>
      {notices.map(({ id, message }) => (
        <InfoStrip key={id} message={message} />
      ))}
      {updateRequired ? (
        <Text style={styles.updateRequired} accessibilityLiveRegion="polite">
          {UPDATE_REQUIRED_REASON}
        </Text>
      ) : null}
      <SessionListScreen sessions={sessions} onOpen={onOpen} hosts={hosts} connections={connections} />
    </>
  );
  const templateProps = {
    workspaces,
    openSession: onOpen,
    openWorkspace,
    actions,
    setHeaderAction,
    hostPresentation,
    notices,
    ...(updateRequired ? { updateRequired: UPDATE_REQUIRED_REASON } : {}),
    otherWorkspacesOpen,
    setOtherWorkspacesOpen,
    sessionView,
    setSessionView,
    pinnedSessionIds,
    ...(pinState.error === undefined ? {} : { pinError: pinState.error }),
  };
  const builtIn = BundledSessions ? (
    <NativeTemplateBoundary fallback={bareList} resetKey={BundledSessions}>
      <BundledSessions {...templateProps} />
    </NativeTemplateBoundary>
  ) : (
    bareList
  );
  return (
    <>
      {TemplateSessions === undefined || TemplateSessions === BundledSessions ? (
        builtIn
      ) : (
        <NativeTemplateBoundary fallback={builtIn} resetKey={TemplateSessions}>
          <TemplateSessions {...templateProps} />
        </NativeTemplateBoundary>
      )}
      {sharing && sharingAvailable ? (
        <SessionSharingRoute
          key={`${sharing.hostId}/${sharing.sessionId}`}
          target={sharing}
          onClose={() => setSharing(null)}
        />
      ) : null}
      <Sheet open={choosingGeneralHost} onOpenChange={setChoosingGeneralHost}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{t('native.app.startSessionOn', 'Start a session on')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            {hostStates.map((entry) => (
              <ComputerRow
                key={entry.host.id}
                name={hostDisplayName(entry.host)}
                status={entry.status}
                disabled={!canRequest(entry)}
                onPress={() => {
                  setChoosingGeneralHost(false);
                  setNewSession({ hostId: entry.host.id });
                }}
              />
            ))}
          </SheetBody>
        </SheetContent>
      </Sheet>
      <CoordinatorProfileSheet
        target={coordinatorTarget}
        coordinatorBlocked={
          coordinatorTarget
            ? assistantCoordinatorBlocked(
                coordinatorTarget,
                workspacesStore.state.byId,
                Object.values(sessionsStore.state.byId).map(({ summary }) => summary),
              )
            : undefined
        }
        onClose={() => setCoordinatorTarget(null)}
        onCreate={async (target, profile, actAsCoordinator) => {
          if (!canMutate(target.owner)) return unavailable.error;
          const hostId = splitHostId(target.owner)?.hostId;
          const result = actAsCoordinator
            ? await addCoordinator(target.workspaceId, target.hostId, profile, true)
            : target.workspaceId === undefined
              ? await createGeneralSession(target.hostId, undefined, profile, true)
              : await createWorkspaceSession(target.workspaceId, undefined, profile, true);
          if ('error' in result) return result.error;
          if ('workspace' in result && result.workspace) applyWorkspaceUpsert({ workspace: result.workspace }, hostId);
          if ('session' in result && result.session) applySessionUpsert({ session: result.session }, hostId);
          return openWhenListed(target.owner, result.sessionId);
        }}
      />
      <NewSessionSheet
        target={
          newSession &&
          ('hostId' in newSession ? canRequestFor(targetOwner(newSession)) : canMutate(targetOwner(newSession)))
            ? newSession
            : null
        }
        context={newSessionContext}
        {...(creationHost && !creationHost.computer
          ? {
              cloud: {
                key: JSON.stringify([creationHost.id, creationHost.networkId, creationHost.person]),
                team: creationHost.displayName || creationHost.label,
                preview: (choice?: string | null) =>
                  previewCloudSession(
                    creationHost,
                    newSession && 'workspaceId' in newSession ? newSession.workspaceId : undefined,
                    choice,
                  ),
              },
            }
          : {})}
        slotProps={() => nativeSlotProps(null, {}, () => undefined)}
      />
      <ResumeSheet
        source={resume && canMutate('sessionId' in resume ? resume.sessionId : resume.workspaceId) ? resume : null}
        onClose={() => setResume(null)}
        onResumed={(sessionId) =>
          openWhenListed(
            resume === null ? '' : 'sessionId' in resume ? resume.sessionId : resume.workspaceId,
            sessionId,
          )
        }
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  // A gentle ask of the person, not a failure.
  updateRequired: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.magenta,
    paddingHorizontal: theme.spacing(5),
    paddingBottom: theme.spacing(2),
  },
}));
