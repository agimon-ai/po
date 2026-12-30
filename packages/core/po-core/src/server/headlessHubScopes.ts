import type { PoApiContext, PoApiMount } from '../exports/packageApi';
import {
  createPoServerHost,
  type LoadedServerPackage,
  type PoServerPackageFailure,
  PoServerScope,
} from '../exports/serverPlugin';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { requireCurrentScope } from '../services/scopeInput';
import type { HeadlessHubState } from './headlessHubState';

export function createHubScopes(
  hub: HeadlessHubState,
): Pick<HeadlessHubState, 'installOptions' | 'serveScope' | 'servedScope' | 'installPackages' | 'uninstallPackages'> {
  const {
    bumpRevision,
    channelHost,
    directEvents,
    emit,
    mountKey,
    openGlobalScope,
    openWorkspaceScope,
    options,
    pluginRegistry,
    receiveMountedChannel,
    releaseChannel,
    scopeHosts,
    sessionService,
    setSessionPendingApprovals,
    startChannel,
    workspaceScopes,
    workspaces,
  } = hub;
  const installOptions = (mount: PoApiMount) => ({
    onNotice: (message: string) => options.onNotice?.(message),
    onPackageFailed: (failure: PoServerPackageFailure) => options.onPackageFailed?.(mount, failure),
    onPackageBorrowed: (name: string) => options.onPackageBorrowed?.(mount, name),
    swap: options.swapMode?.() ?? 'atomic',
  });
  /** Mounts being served, by mount key: held from before a scope opens until its serve settles, cleanup included. */
  const servingScopes = new Map<string, Promise<void>>();
  const serveScope = async (
    suppliedContext?: PoApiContext,
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[] = [],
  ): Promise<void> => {
    if (hub.closed) throw new Error('The headless hub is closed.');
    // A caller built before the rename still passes scope 'global'.
    const context: PoApiContext = suppliedContext
      ? {
          ...suppliedContext,
          scope: requireCurrentScope(suppliedContext.scope),
        }
      : {
          scope: 'host',
          ...(options.hubToken?.() === undefined ? {} : { hubToken: options.hubToken() }),
          sessionService,
          directEvents,
          onNotice: (message) => options.onNotice?.(message),
        };
    if (context.scope === 'session') throw new Error('Session packages belong to their session host.');
    if (context.scope === 'workspace' && (!context.workspaceId || !context.workspaceRoot))
      throw new Error('Workspace mounts require an admitted identity and root.');
    const mount: Exclude<PoApiMount, { scope: 'session' }> =
      context.scope === 'host' ? { scope: 'host' } : { scope: 'workspace', workspaceId: context.workspaceId! };
    const key = mountKey(mount);
    if (scopeHosts.has(key) || servingScopes.has(key)) throw new Error(`The '${key}' scope is already served.`);
    // Deferred, so the reservation is in place before opening the scope can call back into the hub.
    const serving = Promise.resolve().then(() => serveReservedScope(context, mount, key, packages));
    servingScopes.set(key, serving);
    try {
      await serving;
    } finally {
      if (servingScopes.get(key) === serving) servingScopes.delete(key);
    }
  };
  const serveReservedScope = async (
    context: PoApiContext,
    mount: Exclude<PoApiMount, { scope: 'session' }>,
    key: string,
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
  ): Promise<void> => {
    const host = createPoServerHost({
      scope: context.scope,
      context: {
        ...context,
        ...(options.clientDevices === undefined ? {} : { clientDevices: options.clientDevices }),
        homeDirectory: context.homeDirectory ?? options.platform.homeDirectory,
        sessionService: channelHost('', mount).sessionService,
        directEvents: channelHost('', mount).directEvents,
        receiveChannel: (sessionId, frameType, payload, connectionId) =>
          receiveMountedChannel(mount, sessionId, frameType, payload, connectionId),
        bumpRevision: (name) =>
          bumpRevision(mount.scope === 'host' ? `host:${name}` : `workspace:${mount.workspaceId}:${name}`),
        ...(mount.scope === 'host' ? { setSessionPendingApprovals } : {}),
      },
      mountChannel: (channel, owner) => {
        const started = startChannel(channel, mount, owner);
        if (started === undefined) return { mounted: false, dispose: () => undefined };
        return {
          mounted: true,
          dispose: () => releaseChannel(channel, started),
        };
      },
      pluginRegistry,
    });
    let scope: PoServerScope | undefined;
    let opening: Promise<PoServerScope> | undefined;
    try {
      opening = mount.scope === 'host' ? openGlobalScope() : openWorkspaceScope(mount.workspaceId);
      scope = await opening;
      await scope.serve({
        host,
        platform: options.platform,
        mediaReleaseOwner: context.mediaArbitration ?? options.mediaReleaseOwner ?? hub,
        ...(options.computerUse === undefined ? {} : { computerUse: options.computerUse }),
      });
      scopeHosts.set(key, { host, scope });
      await scope.install(packages, installOptions(mount));
      if (hub.closed) throw new Error('The headless hub was closed while serving a scope.');
      if (mount.scope === 'workspace') {
        const workspace = {
          ...workspaces.get(mount.workspaceId),
          id: mount.workspaceId,
          root: context.workspaceRoot!,
          available: true,
        };
        workspaces.set(mount.workspaceId, workspace);
        emit({ kind: 'workspace_upsert', workspace });
      }
    } catch (error) {
      if (scopeHosts.get(key)?.host === host) scopeHosts.delete(key);
      host.dispose();
      // Discarded with what it installed, so serving it again opens a fresh scope. The host scope
      // is served once, at the server's start, before any level opens below it. Only this open is
      // evicted: a newer open of the same level may already have replaced it.
      if (mount.scope === 'workspace') {
        if (workspaceScopes.get(mount.workspaceId) === opening) workspaceScopes.delete(mount.workspaceId);
      } else if (hub.globalScope === opening) hub.globalScope = undefined;
      await scope?.dispose();
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  };
  const servedScope = (mount: PoApiMount): PoServerScope => {
    if (mount.scope === 'session') throw new Error('Session packages belong to their session host.');
    if (hub.closed) throw new Error('The headless hub is closed.');
    const served = scopeHosts.get(mountKey(mount));
    if (served === undefined) throw new Error(`The '${mountKey(mount)}' scope is not served.`);
    return served.scope;
  };
  const installPackages = async (
    mount: PoApiMount,
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
  ): Promise<readonly string[]> => servedScope(mount).reload(packages, installOptions(mount));
  const uninstallPackages = async (mount: PoApiMount, names: readonly string[]): Promise<readonly string[]> =>
    servedScope(mount).uninstall(names);
  return { installOptions, serveScope, servedScope, installPackages, uninstallPackages };
}

export function createHubShutdown(hub: HeadlessHubState): Pick<HeadlessHubState, 'shutdownHub'> {
  const {
    appliedOwnerKeys,
    avatarIcons,
    channels,
    closeSession,
    compositionRefreshers,
    directEvents,
    lifecycle,
    listeners,
    peerProfileRebinders,
    pendingCreates,
    pluginRegistry,
    presentationCleanups,
    profileRefreshers,
    scopeHosts,
    selectedProfileNames,
    sessionShutdowns,
    sessions,
    startSessionShutdown,
    subscriptions,
    workspacePresence,
    workspaceScopes,
    workspaces,
  } = hub;
  /** Runs every teardown step even when an earlier one throws, then reports all failures together. */
  async function shutdownHub(): Promise<void> {
    const ids = [...sessions.keys()];
    hub.closed = true;
    lifecycle.seal();
    const startupShutdowns = lifecycle
      .list()
      .filter(({ sessionId }) => pendingCreates.has(sessionId) || lifecycle.opening(sessionId) !== undefined)
      .map(({ sessionId }) => closeSession(sessionId, { keepDormant: true, reason: 'host_shutdown' }));
    const failures: unknown[] = [];
    const attempt = (step: () => void): void => {
      try {
        step();
      } catch (error) {
        failures.push(error);
      }
    };
    attempt(() => directEvents.close());
    for (const unsubscribe of subscriptions) attempt(unsubscribe);
    subscriptions.clear();
    for (const cleanup of presentationCleanups.values()) attempt(cleanup);
    presentationCleanups.clear();
    compositionRefreshers.clear();
    profileRefreshers.clear();
    peerProfileRebinders.clear();
    selectedProfileNames.clear();
    appliedOwnerKeys.clear();
    avatarIcons.clear();
    attempt(() => pluginRegistry.dispose());
    for (const presence of workspacePresence.values()) attempt(() => presence.clear());
    workspaces.clear();
    for (const { source } of channels.values()) attempt(() => source.close());
    channels.clear();
    listeners.clear();
    const shutdowns: Promise<void>[] = [...sessionShutdowns.values()]
      .filter(({ pending }) => pending)
      .map(({ join }) => join());
    shutdowns.push(...startupShutdowns);
    for (const id of ids) {
      const session = sessions.get(id);
      if (session !== undefined && !sessionShutdowns.has(id)) shutdowns.push(startSessionShutdown(session));
    }
    sessions.clear();
    const outcomes = await Promise.allSettled(shutdowns);
    for (const outcome of outcomes) if (outcome.status === 'rejected') failures.push(outcome.reason);
    // Last, so sessions shut down while the levels they reuse still run, and anything a failed
    // shutdown left open unwinds with its level. The host scope disposes the workspaces first.
    try {
      await (await hub.globalScope)?.dispose();
    } catch (error) {
      failures.push(error);
    }
    for (const { host } of scopeHosts.values()) attempt(() => host.dispose());
    scopeHosts.clear();
    workspaceScopes.clear();
    if (failures.length) throw new AggregateError(failures, 'Mount shutdown failed');
  }
  return { shutdownHub };
}
