import type {
  PoAppliedProfileIdentity,
  PoHubDormantSession,
  PoSessionCommunicationEndpoint,
  PoSessionPeerDescription,
  PoSessionPeerGraphEntry,
  PoSessionPeerProfile,
} from '../exports/hubChannel';
import { assistantCardLabel, COORDINATOR_SESSION_PROVENANCE } from '../exports/hubChannel';
import { isTrustedAssistantMetadata } from '../schemas/hubChannelSelection';
import { normalizeSessionGroupName } from '../schemas/sessionProtocol';
import { sha256 } from '../services/runtimeIdentity';
import { CONTROL_CHARACTERS, MAX_SESSION_SUMMARY } from './headlessHubHelpers';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubSession } from './headlessHubTypes';

export function createHubCommunication(
  hub: HeadlessHubState,
): Pick<HeadlessHubState, 'announceCommunicationReady' | 'bindCommunication'> {
  const {
    bumpRevision,
    canCommunicate,
    communicationRoute,
    communicationEndpoints,
    deliver,
    effectiveStatus,
    options,
    peerProfileRebinders,
    sessionShutdowns,
    sessions,
    summaries,
  } = hub;
  const announceCommunicationReady = (sessionId: string): void => {
    const current = communicationEndpoints.get(sessionId);
    if (!current || !sessions.has(sessionId)) return;
    for (const listener of current.registrationListeners) listener();
    current.registrationListeners.clear();
    if (!current.ready) return;
    for (const [peerSessionId, peer] of communicationEndpoints) {
      if (!peer.ready || !sessions.has(peerSessionId) || !canCommunicate(sessionId, peerSessionId)) continue;
      for (const listener of current.readyListeners) listener(peerSessionId);
      for (const listener of peer.readyListeners) listener(sessionId);
    }
  };

  const bindCommunication = (sessionId: string): PoSessionCommunicationEndpoint => {
    const existing = communicationEndpoints.get(sessionId);
    if (existing !== undefined) return existing.endpoint;
    const listeners = new Map<string, Set<(sourceSessionId: string, payload: unknown) => void>>();
    const readyListeners = new Set<(peerSessionId: string) => void>();
    let endpoint!: PoSessionCommunicationEndpoint;
    const record = {
      listeners,
      readyListeners,
      registrationListeners: new Set<() => void>(),
      ready: false,
      profile: undefined as PoSessionPeerProfile | undefined,
      pendingExplicitClear: false,
      lastPersistedIdentity: undefined as PoAppliedProfileIdentity | undefined,
      hasPersistedIdentity: false,
      get endpoint() {
        return endpoint;
      },
    };
    const describe = (
      peerSessionId: string,
      saved?: readonly PoHubDormantSession[],
    ): PoSessionPeerDescription | undefined => {
      if (communicationEndpoints.get(sessionId) !== record) return undefined;
      const route = communicationRoute(sessionId, peerSessionId, saved);
      if (!route) return undefined;
      const { input, peer } = route;
      const source = sessions.get(sessionId)!;
      const live = sessions.get(peerSessionId);
      const own = source.groups ?? [];
      const sharedGroups = (peer.groups ?? []).filter((group) => own.includes(group));
      const groupOnly =
        sharedGroups.length > 0 &&
        !options.communicationPolicy?.({
          ...input,
          source: { ...input.source, groups: [] },
          target: { ...input.target, groups: [] },
        });
      const profile = live?.profile?.displayName ?? live?.profile?.name;
      const coordinator = options.coordinationPolicy?.(input);
      const reverse = { ...input, source: input.target, target: input.source };
      const coordinated = options.communicationPolicy?.(reverse) && options.coordinationPolicy?.(reverse);
      const local = source.workspaceId !== undefined && source.workspaceId === peer.workspaceId;
      // po-assistant-terminology: ignore - host-owned legacy trusted assistant marker
      const memberRole =
        local && coordinator && source.bot !== undefined
          ? ('manager' as const)
          : local && coordinated && peer.bot !== undefined
            ? ('report' as const)
            : undefined;
      const summary = live && summaries.get(peerSessionId);
      const status = live && effectiveStatus(peerSessionId);
      return {
        sessionId: peerSessionId,
        name: peer.name,
        ...(!live && { state: 'dormant' as const }),
        ...(profile === undefined ? {} : { profile }),
        ...(memberRole ? { memberRole } : {}),
        ...(input.positionRole && { positionRole: input.positionRole }),
        ...(coordinator ? { coordinator: true as const } : {}),
        ...(coordinated ? { coordinated: true as const } : {}),
        sharedGroups,
        ...(groupOnly ? { groupOnly: true as const } : {}),
        ...(summary === undefined ? {} : { summary }),
        ...(status === undefined ? {} : { status }),
        ...(live?.phase === undefined ? {} : { phase: live.phase }),
        ...(live?.awaitingInput ? { awaitingInput: true } : {}),
        ...(live?.lastSettledAt === undefined ? {} : { lastSettledAt: live.lastSettledAt }),
      };
    };
    const eligible = (row: HeadlessHubSession | PoHubDormantSession) => {
      const workspace = row.workspaceId && hub.workspaces.get(row.workspaceId);
      return (
        !!workspace &&
        workspace.available !== false &&
        workspace.sandbox === undefined &&
        row.parentSessionId === undefined &&
        (row.sessionProvenance === undefined || row.sessionProvenance === COORDINATOR_SESSION_PROVENANCE)
      );
    };
    const canListContacts = () => {
      const source = sessions.get(sessionId);
      return (
        !hub.closed &&
        communicationEndpoints.get(sessionId) === record &&
        !!options.communicationPolicy &&
        !!source &&
        eligible(source)
      );
    };
    let pendingProfile: Promise<void> | undefined;
    endpoint = {
      sessionId,
      get sessionName() {
        return sessions.get(sessionId)?.name;
      },
      get assistantLabel() {
        const session = sessions.get(sessionId);
        return session === undefined ? undefined : assistantCardLabel(hub.present(session));
      },
      get groups() {
        return sessions.get(sessionId)?.groups ?? [];
      },
      publish(targetSessionId, type, payload) {
        if (communicationEndpoints.get(sessionId) !== record || !sessions.has(targetSessionId)) return false;
        if (!canCommunicate(sessionId, targetSessionId)) return false;
        const target = communicationEndpoints.get(targetSessionId);
        if (target?.ready !== true) return false;
        deliver(target.listeners.get(type) ?? [], sessionId, payload);
        return true;
      },
      subscribe(type, listener) {
        const current = listeners.get(type) ?? new Set<(sourceSessionId: string, payload: unknown) => void>();
        current.add(listener);
        listeners.set(type, current);
        return () => {
          current.delete(listener);
          if (current.size === 0) listeners.delete(type);
        };
      },
      onRegistered(listener) {
        if (sessions.has(sessionId)) listener();
        else record.registrationListeners.add(listener);
        return () => record.registrationListeners.delete(listener);
      },
      onPeerReady(listener) {
        readyListeners.add(listener);
        if (!record.ready) {
          record.ready = true;
          announceCommunicationReady(sessionId);
        } else {
          for (const [peerSessionId, peer] of communicationEndpoints) {
            if (peer.ready && sessions.has(peerSessionId) && canCommunicate(sessionId, peerSessionId))
              listener(peerSessionId);
          }
        }
        return () => readyListeners.delete(listener);
      },
      describePeer: (id) => describe(id),
      listPeers() {
        if (hub.closed || communicationEndpoints.get(sessionId) !== record) return [];
        const saved = options.dormantSessions?.() ?? [];
        const ids = new Set<string>();
        for (const [id, peer] of communicationEndpoints) if (peer.ready) ids.add(id);
        for (const row of saved) if (!sessions.has(row.sessionId)) ids.add(row.sessionId);
        return [...ids].flatMap((id) => describe(id, saved) ?? []);
      },
      localContactState(id) {
        if (!canListContacts() || id === sessionId || id.startsWith('peer/')) return undefined;
        const live = sessions.get(id);
        if (live) return eligible(live) ? 'live' : undefined;
        return options.dormantSessions?.().some((row) => row.sessionId === id && eligible(row)) ? 'dormant' : undefined;
      },
      listLocalContacts() {
        if (!canListContacts()) return [];
        const contacts = new Map<string, { sessionId: string; name: string; state?: 'dormant' }>();
        // Never turn private conversations into a host-wide directory. Ordinary sessions
        // still have their normal routes, including a person's mention of a specific session.
        const visible = (id: string, row: HeadlessHubSession | PoHubDormantSession) =>
          id !== sessionId &&
          !id.startsWith('peer/') &&
          eligible(row) &&
          (isTrustedAssistantMetadata(row) || row.sessionProvenance === COORDINATOR_SESSION_PROVENANCE);
        for (const [id, session] of sessions) {
          if (visible(id, session)) contacts.set(id, { sessionId: id, name: session.name });
        }
        for (const row of options.dormantSessions?.() ?? []) {
          if (sessions.has(row.sessionId) || !visible(row.sessionId, row)) continue;
          contacts.set(row.sessionId, { sessionId: row.sessionId, name: row.name, state: 'dormant' });
        }
        return [...contacts.values()];
      },
      listStoppedGroupPeers() {
        if (hub.closed || communicationEndpoints.get(sessionId) !== record) return [];
        const source = sessions.get(sessionId);
        const own = new Set((source?.groups ?? []).map(normalizeSessionGroupName).filter((group) => group !== ''));
        if (own.size === 0) return [];
        const stopped: {
          readonly sessionId: string;
          readonly name: string;
          readonly sharedGroups: readonly string[];
        }[] = [];
        for (const dormant of options.dormantSessions?.() ?? []) {
          if (dormant.sessionId === sessionId || sessions.has(dormant.sessionId)) continue;
          if (!Array.isArray(dormant.groups) || dormant.groups.length === 0) continue;
          const sharedGroups = [
            ...new Set(
              dormant.groups
                .filter((group): group is string => typeof group === 'string')
                .map(normalizeSessionGroupName)
                .filter((group) => group !== '' && own.has(group)),
            ),
          ];
          if (sharedGroups.length === 0) continue;
          stopped.push({
            sessionId: dormant.sessionId,
            name: dormant.name,
            sharedGroups,
          });
        }
        return stopped;
      },
      setPeerProfile(profile, setOptions) {
        if (communicationEndpoints.get(sessionId) !== record) return;
        const nextIdentity: PoAppliedProfileIdentity | undefined =
          profile?.identity === undefined
            ? undefined
            : {
                name: profile.identity.name,
                origin: profile.identity.origin,
                sourceId: profile.identity.sourceId,
                ...(profile.identity.sourceRoot === undefined ? {} : { sourceRoot: profile.identity.sourceRoot }),
                ...(profile.identity.bindingKey === undefined ? {} : { bindingKey: profile.identity.bindingKey }),
                ...(profile.identity.catalogDigest === undefined
                  ? {}
                  : { catalogDigest: profile.identity.catalogDigest }),
              };
        const nextProfile =
          profile === undefined
            ? undefined
            : {
                catalogKey: profile.catalogKey,
                label: profile.label,
                ...(nextIdentity === undefined ? {} : { identity: nextIdentity }),
                capabilities: profile.capabilities.map(({ kind, source, name }) => ({ kind, source, name })),
              };
        const persistClear = setOptions?.persistClear === true;
        const current = () =>
          communicationEndpoints.get(sessionId) === record && !hub.closed && !sessionShutdowns.get(sessionId)?.pending;
        const apply = async () => {
          if (!current()) return;
          const needsPersist =
            nextIdentity !== undefined
              ? !record.hasPersistedIdentity ||
                JSON.stringify(record.lastPersistedIdentity ?? null) !== JSON.stringify(nextIdentity)
              : persistClear && (!record.hasPersistedIdentity || record.lastPersistedIdentity !== undefined);
          let committed = false;
          if (needsPersist) {
            const persisted = options.onAppliedProfileChanged
              ? await options.onAppliedProfileChanged(sessionId, nextIdentity)
              : true;
            if (!current()) return;
            if (persisted === false && sessions.has(sessionId))
              throw new Error('The applied profile could not be durably recorded.');
            if (persisted !== false) {
              record.hasPersistedIdentity = true;
              record.lastPersistedIdentity = nextIdentity;
              committed = true;
            }
          }
          record.profile = nextProfile;
          if (nextIdentity !== undefined) {
            record.pendingExplicitClear = false;
          } else if (persistClear) {
            record.pendingExplicitClear = true;
          }
          if (committed) bumpRevision('host:workspace-coordination');
          peerProfileRebinders.get(sessionId)?.(nextIdentity, persistClear);
        };
        if (!options.onAppliedProfileChanged) return apply();
        const write = pendingProfile ? pendingProfile.then(apply, apply) : apply();
        pendingProfile = write;
        return write.finally(() => {
          if (pendingProfile === write) pendingProfile = undefined;
        });
      },
      readPeerGraph() {
        if (communicationEndpoints.get(sessionId) !== record || hub.closed) return { peers: [] };
        const entry = (
          id: string,
          flags: Pick<PoSessionPeerGraphEntry, 'self' | 'coordinator' | 'coordinated' | 'groups' | 'sharedGroups'>,
        ): PoSessionPeerGraphEntry | undefined => {
          const session = sessions.get(id);
          if (session === undefined) return undefined;
          const profile = communicationEndpoints.get(id)?.profile;
          const configured = (profile?.capabilities ?? []).map((capability) => ({ ...capability }));
          const snapshot = session.host.host?.inspectCapabilities();
          // An unready or switching inventory says nothing about what is applied, so it gives no evidence.
          const applied = snapshot?.ready
            ? configured.filter((capability) =>
                snapshot.capabilities.some(
                  (live) =>
                    live.active &&
                    live.discoverable &&
                    live.kind === capability.kind &&
                    live.source === capability.source &&
                    live.name === capability.name,
                ),
              )
            : undefined;
          const status = effectiveStatus(id);
          return {
            sessionId: id,
            name: session.name.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_SESSION_SUMMARY) || id,
            ...(session.bot !== undefined ? { trustedAssistant: true } : {}),
            ...flags,
            ...(session.phase === undefined ? {} : { phase: session.phase }),
            ...(session.awaitingInput ? { awaitingInput: true } : {}),
            ...(status === undefined ? {} : { status }),
            ...(profile === undefined
              ? {}
              : {
                  profile: {
                    id: sha256(JSON.stringify([session.workspaceId ?? id, profile.catalogKey])),
                    label:
                      profile.label.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_SESSION_SUMMARY) || 'Profile',
                  },
                }),
            capabilities: { configured, ...(applied === undefined ? {} : { applied }) },
          };
        };
        const ownGroups = [
          ...new Set(
            (sessions.get(sessionId)?.groups ?? []).map(normalizeSessionGroupName).filter((group) => group !== ''),
          ),
        ];
        const self = entry(sessionId, {
          self: true,
          ...(ownGroups.length > 0 ? { groups: ownGroups } : {}),
        });
        if (self === undefined) return { peers: [] };
        const peers = (endpoint.listPeers?.() ?? []).flatMap((peer) => {
          if (peer.state === 'dormant')
            return [
              {
                sessionId: peer.sessionId,
                name: peer.name.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_SESSION_SUMMARY) || peer.sessionId,
                state: peer.state,
                ...(peer.coordinator && { coordinator: true as const }),
                ...(peer.coordinated && { coordinated: true as const }),
                ...(peer.sharedGroups.length && { sharedGroups: [...peer.sharedGroups] }),
                capabilities: { configured: [] },
              },
            ];
          const described = entry(peer.sessionId, {
            ...(peer.coordinator ? { coordinator: true as const } : {}),
            ...(peer.coordinated ? { coordinated: true as const } : {}),
            ...(peer.sharedGroups.length > 0 ? { sharedGroups: [...peer.sharedGroups] } : {}),
          });
          return described === undefined ? [] : [described];
        });
        const orgChart = options.orgChartProjection?.projectForPeerGraph(sessionId);
        return { peers: [self, ...peers], ...(orgChart === undefined ? {} : { orgChart }) };
      },
      close() {
        if (communicationEndpoints.get(sessionId)?.endpoint !== endpoint) return;
        communicationEndpoints.delete(sessionId);
        listeners.clear();
        readyListeners.clear();
        record.registrationListeners.clear();
      },
    };
    communicationEndpoints.set(sessionId, record);
    return endpoint;
  };
  return { announceCommunicationReady, bindCommunication };
}
