import type {
  PoDirectEventBus,
  PoHubDormantSession,
  PoPosition,
  PoSessionCommunicationPolicyInput,
  PoHubReservedWorktreeProvisioner,
} from '../exports/hubChannel';
import type { PoApiMount } from '../exports/packageApi';
import { CHANNEL_PRIORITY } from './headlessHubHelpers';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubSession, StartedChannel } from './headlessHubTypes';

export function createHubPolicy(
  hub: HeadlessHubState,
): Pick<
  HeadlessHubState,
  | 'mountKey'
  | 'belongs'
  | 'ownedBy'
  | 'canClose'
  | 'communicationRoute'
  | 'canCommunicate'
  | 'registerReservedWorktreeProvisioner'
  | 'worktreeProvisionerFor'
  | 'reaches'
  | 'selectedChannels'
  | 'selectedChannel'
  | 'serves'
  | 'directEventKey'
  | 'directEvents'
> {
  const {
    channels,
    deliver,
    directEventLatest,
    directEventListeners,
    launchLinks,
    maxDirectEventLatest,
    mentions,
    options,
    sessionPair,
    sessions,
    workspacePresence,
    workspaces,
    worktreeProvisioners,
  } = hub;

  const mountKey = (mount: PoApiMount): string =>
    mount.scope === 'host'
      ? 'host'
      : mount.scope === 'workspace'
        ? `workspace:${mount.workspaceId}`
        : `session:${mount.sessionId}`;
  const belongs = (mount: PoApiMount, session: Pick<HeadlessHubSession, 'id' | 'workspaceId'>): boolean =>
    mount.scope === 'host' ||
    (mount.scope === 'workspace' ? session.workspaceId === mount.workspaceId : session.id === mount.sessionId);
  /** The live session `sessionId` is one this mount serves. */
  const ownedBy = (mount: PoApiMount, sessionId: string): boolean => {
    const session = sessions.get(sessionId);
    return session !== undefined && belongs(mount, session);
  };
  const canClose = (
    mount: PoApiMount,
    session: Pick<HeadlessHubSession, 'id' | 'workspaceId' | 'parentSessionId'>,
  ): boolean => belongs(mount, session) || (mount.scope === 'session' && session.parentSessionId === mount.sessionId);
  // A saved peer supplies identity, not a runtime. Only use relationships the host can
  // still verify, never historical file overlap or an inferred mention or launch.
  const communicationRoute = (sourceId: string, targetId: string, saved?: readonly PoHubDormantSession[]) => {
    const source = sessions.get(sourceId);
    if (hub.closed || !source || sourceId === targetId || !options.communicationPolicy) return undefined;
    const dormantSessions = saved ?? options.dormantSessions?.() ?? [];
    const live = sessions.get(targetId);
    const peer = live ?? dormantSessions.find((item) => item.sessionId === targetId);
    if (!peer) return undefined;
    if (!live) {
      const workspace = peer.workspaceId && workspaces.get(peer.workspaceId);
      // A released child is closed to its parent. Sandbox mirrors have a different inbox.
      if (
        !workspace ||
        workspace.sandbox !== undefined ||
        workspace.available === false ||
        peer.parentSessionId !== undefined ||
        source.parentSessionId === targetId
      )
        return undefined;
    }
    // An explicit, active line can cross workspaces. Never climb past a vacant seat or grant coordination.
    const positionRole = (): PoSessionCommunicationPolicyInput['positionRole'] => {
      const positions = options.positions?.();
      if (!positions || source.parentSessionId || peer.parentSessionId) return undefined;
      const holder = (sessionId: string, workspaceId: string | undefined) => {
        const workspace = workspaceId && workspaces.get(workspaceId);
        if (!workspace || workspace.available === false || workspace.sandbox !== undefined) return undefined;
        const check = positions.verifyCaller({ sessionId, main: true });
        return check.ok && check.position.workspaceId === workspaceId ? check.position : undefined;
      };
      const from = holder(sourceId, source.workspaceId);
      if (!from) return undefined;
      const to = holder(targetId, peer.workspaceId);
      if (!to) return undefined;
      // Use the same current workspace lines as the position chart, not a stale hub registration.
      const chart =
        from.role === 'lead' && to.role === 'lead' ? options.orgChartProjection?.workspaceStructure?.() : undefined;
      const reports = (member: PoPosition, manager: PoPosition) => {
        if (member.lineSuspended) return false;
        if (member.reportsTo !== undefined) return member.reportsTo === manager.id;
        if (manager.role !== 'lead') return false;
        if (member.role === 'member') return member.workspaceId === manager.workspaceId;
        // A lead follows its workspace's direct reporting line, not another lead under that supervisor.
        if (chart) {
          const current = chart.find((entry) => entry.id === member.workspaceId);
          const upstream = chart.find((entry) => entry.id === manager.workspaceId);
          if (!current?.available || !upstream?.available || current.home || current.reportsTo?.suspended) return false;
          return current.reportsTo ? current.reportsTo.workspaceId === upstream.id : upstream.home;
        }
        const workspace = workspaces.get(member.workspaceId);
        if (!workspace || workspace.kind === 'session' || workspace.reportsTo?.suspended) return false;
        return workspace.reportsTo
          ? workspace.reportsTo.workspaceId === manager.workspaceId
          : workspaces.get(manager.workspaceId)?.kind === 'session';
      };
      if (reports(from, to)) return 'manager';
      return reports(to, from) ? 'report' : undefined;
    };
    const input: PoSessionCommunicationPolicyInput = {
      positionRole: positionRole(),
      source,
      target: live ?? {
        id: targetId,
        workspaceId: peer.workspaceId,
        sessionProvenance: peer.sessionProvenance,
        groups: peer.groups,
      },
      sessions: [...sessions.values()],
      dormantSessions,
      workspaces: [...workspaces.values()],
      filesOverlap:
        !!live &&
        source.workspaceId !== undefined &&
        source.workspaceId === peer.workspaceId &&
        workspacePresence.get(source.workspaceId)?.canCommunicate(sourceId, targetId) === true,
      mentioned:
        mentions.get(sourceId)?.active.has(targetId) === true || mentions.get(targetId)?.active.has(sourceId) === true,
      launched: launchLinks.has(sessionPair(sourceId, targetId)),
    };
    return options.communicationPolicy(input) === true ? { input, peer } : undefined;
  };
  const canCommunicate = (sourceId: string, targetId: string): boolean =>
    communicationRoute(sourceId, targetId) !== undefined;
  const registerReservedWorktreeProvisioner = (
    mount: PoApiMount,
    provisioner: PoHubReservedWorktreeProvisioner,
  ): (() => void) => {
    const key = mountKey(mount);
    if (worktreeProvisioners.has(key)) throw new Error('A worktree provisioner is already registered.');
    worktreeProvisioners.set(key, { mount, provisioner });
    return () => {
      if (worktreeProvisioners.get(key)?.provisioner === provisioner) worktreeProvisioners.delete(key);
    };
  };
  const worktreeProvisionerFor = (parent: HeadlessHubSession): PoHubReservedWorktreeProvisioner | undefined => {
    let provisioner: PoHubReservedWorktreeProvisioner | undefined;
    let priority = -1;
    for (const { mount, provisioner: candidate } of worktreeProvisioners.values()) {
      if (!belongs(mount, parent) || CHANNEL_PRIORITY[mount.scope] <= priority) continue;
      provisioner = candidate;
      priority = CHANNEL_PRIORITY[mount.scope];
    }
    return provisioner;
  };
  /**
   * A mirror of a session another host runs (a sandbox container) is served only by channels mounted on that session:
   * the container's own, merged by the router. Host-level and workspace channels would read host-side state the
   * mirror has none of (it carries no admitted environment), so they never reach it.
   */
  const reaches = (mount: PoApiMount, session: HeadlessHubSession): boolean =>
    belongs(mount, session) && (mount.scope === 'session' || session.host.agentSession === undefined);
  const selectedChannels = (session: HeadlessHubSession): StartedChannel[] => {
    const selected = new Map<string, StartedChannel>();
    for (const started of channels.values()) {
      if (!reaches(started.mount, session)) continue;
      const previous = selected.get(started.channel.frameType);
      if (!previous || CHANNEL_PRIORITY[started.mount.scope] > CHANNEL_PRIORITY[previous.mount.scope])
        selected.set(started.channel.frameType, started);
    }
    return [...selected.values()];
  };
  const selectedChannel = (session: HeadlessHubSession, frameType: string): StartedChannel | undefined =>
    selectedChannels(session).find((started) => started.channel.frameType === frameType);
  /**
   * One channel serves a session: the narrowest mount that reaches it. A package that
   * registers the same channel globally and per workspace would otherwise run two
   * sources against one session, and only the narrower one can publish or receive.
   *
   * Compared by mount scope rather than identity so a channel being started already
   * knows which sessions it is taking over.
   */
  const serves = (mount: PoApiMount, frameType: string, session: HeadlessHubSession): boolean => {
    if (!reaches(mount, session)) return false;
    const current = selectedChannel(session, frameType);
    return current === undefined || CHANNEL_PRIORITY[mount.scope] >= CHANNEL_PRIORITY[current.mount.scope];
  };

  const directEventKey = (frameType: string, sessionId: string): string => `${frameType}\0${sessionId}`;
  const directEvents: PoDirectEventBus = {
    publish(frameType, sessionId, payload, options) {
      if (hub.closed) return;
      const key = directEventKey(frameType, sessionId);
      if (options?.retain === false) directEventLatest.delete(key);
      else directEventLatest.set(key, payload);
      while (directEventLatest.size > maxDirectEventLatest) {
        const oldest = directEventLatest.keys().next().value;
        if (oldest === undefined) break;
        directEventLatest.delete(oldest);
      }
      deliver(directEventListeners.get(key) ?? [], payload);
    },
    subscribe(frameType, sessionId, listener, options) {
      if (hub.closed) return () => undefined;
      const key = directEventKey(frameType, sessionId);
      const listeners = directEventListeners.get(key) ?? new Set<(payload: unknown) => void>();
      listeners.add(listener);
      directEventListeners.set(key, listeners);
      if (options?.replayLatest && directEventLatest.has(key)) listener(directEventLatest.get(key));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        listeners.delete(listener);
        if (listeners.size === 0) directEventListeners.delete(key);
      };
    },
    clearSession(sessionId) {
      const suffix = `\0${sessionId}`;
      for (const key of directEventLatest.keys()) if (key.endsWith(suffix)) directEventLatest.delete(key);
    },
    close() {
      directEventListeners.clear();
      directEventLatest.clear();
    },
  };
  return {
    mountKey,
    belongs,
    ownedBy,
    canClose,
    communicationRoute,
    canCommunicate,
    registerReservedWorktreeProvisioner,
    worktreeProvisionerFor,
    reaches,
    selectedChannels,
    selectedChannel,
    serves,
    directEventKey,
    directEvents,
  };
}
