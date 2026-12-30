import { useT } from '@agimon-ai/po-core/web';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import type {
  ExternalPluginsView,
  ExternalServerRow,
  McpAuthorizationWire,
  McpPluginOwner,
  PluginEntry,
  PluginScope,
  SignInTarget,
} from '../../../types/plugins';
import {
  checkPluginServerEnvironment,
  DEFAULT_ENVIRONMENT_ID,
  type PluginEnvironmentAuthSnapshot,
  readPluginEnvironmentAuthSnapshot,
  type ServerEnvironmentAuth,
} from '../../lib/pluginEnvironmentAuth';
import { changeExternalPlugin, readMcpSignIn, saveMcpKey, startMcpSignIn } from '../../lib/pluginMarketplaceApi';
import { listSettingsRepositories } from '../../lib/settingsApi';
import { AgentPluginUpdate } from './AgentPluginUpdate';
import { ExternalPluginView, type ExternalTab, type ServerEnvironmentAuthView } from './ExternalPluginView';

const SIGN_IN_POLL_MS = 1000;
const SIGN_IN_ENDED = new Set(['failed', 'cancelled', 'expired']);

type Target = { id: string; name: string };
type Step = readonly [Parameters<typeof changeExternalPlugin>[0], Record<string, unknown>];

/** A changed route must not reuse a dialog, credential draft, or pending response. */
export function ExternalPluginPage(props: Parameters<typeof ScopedPlugin>[0]) {
  return (
    <ScopedPlugin
      key={JSON.stringify([props.entry.id, props.scope.kind, props.scope.host, props.workspace?.id])}
      {...props}
    />
  );
}

/**
 * One Codex or Claude Code plugin. Domains are po-domain's, written to the scope's own file; the
 * MCP servers are po-mcp's, read per environment without contacting providers automatically.
 * Explicit per-environment checks contact only the selected server and environment.
 */
function ScopedPlugin({
  entry,
  view,
  scope,
  scopeSwitch,
  tab,
  focusDomains = false,
  onTabChange,
  workspace,
  offline,
  onBack,
  onView,
}: {
  entry: PluginEntry;
  view: ExternalPluginsView;
  scope: PluginScope;
  scopeSwitch?: ReactNode;
  tab: ExternalTab;
  focusDomains?: boolean;
  onTabChange: (tab: ExternalTab) => void;
  /** The workspace the Plugins page was opened for, if any. */
  workspace?: Target;
  offline: boolean;
  onBack: () => void;
  onView: (view: ExternalPluginsView) => void;
}) {
  const t = useT();
  const plugin = view.plugins.find((candidate) => candidate.name === entry.name);
  const pluginName = plugin?.name ?? entry.name;
  const mcpServers = plugin?.mcpServers ?? [];
  const serverKey = mcpServers.join('\0');
  const domainWorkspace = scope.kind === 'workspace' ? workspace?.id : undefined;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const unavailable = offline || (scope.kind === 'workspace' && !domainWorkspace);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();

  // Servers connect from a workspace: the one the page is for, else one that is open, else the first.
  const [found, setFound] = useState<Target | null>();
  const target = workspace ?? found;
  const showServers = tab === 'settings' && Boolean(mcpServers.length) && !unavailable;
  useEffect(() => {
    if (workspace !== undefined || !showServers || found !== undefined) return undefined;
    let current = true;
    void listSettingsRepositories().then((result) => {
      const repositories = result.ok ? result.repositories : [];
      const pick = repositories.find((repository) => repository.active) ?? repositories[0];
      if (current) setFound(pick === undefined ? null : { id: pick.id, name: pick.name });
    });
    return () => {
      current = false;
    };
  }, [workspace, showServers, found]);

  const [snapshots, setSnapshots] = useState<Record<string, PluginEnvironmentAuthSnapshot>>({});
  const [refreshingServers, setRefreshingServers] = useState<Record<string, boolean>>({});
  const [snapshotErrors, setSnapshotErrors] = useState<Record<string, string | undefined>>({});
  const [lastReadLabels, setLastReadLabels] = useState<Record<string, string>>({});
  const [checkingTarget, setCheckingTarget] = useState<{ serverName: string; environmentId: string }>();
  const [serverBusy, setServerBusy] = useState<string>();
  const [signInError, setSignInError] = useState<string>();
  const [defaultConfirm, setDefaultConfirm] = useState<{
    server: string;
    owner: McpPluginOwner;
    targets: SignInTarget[];
  }>();
  const [flow, setFlow] = useState<McpAuthorizationWire>();
  const [keyFor, setKeyFor] = useState<ExternalServerRow & { environmentId: string }>();
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState<string>();

  const targetId = target?.id;
  const request = useRef(0);
  const needsCatalog = useRef(true);
  const snapshotsRef = useRef(snapshots);
  snapshotsRef.current = snapshots;

  const refreshServer = useCallback(
    async (serverName: string, options?: { expectedOwner?: McpPluginOwner }) => {
      if (targetId === undefined || !mounted.current) return;
      const token = ++request.current;
      setRefreshingServers((current) => ({ ...current, [serverName]: true }));
      setSnapshotErrors((current) => ({ ...current, [serverName]: undefined }));
      setSignInError(undefined);
      const snapshot = await readPluginEnvironmentAuthSnapshot({
        repositoryId: targetId,
        pluginName,
        serverName,
        ...(options?.expectedOwner === undefined ? {} : { expectedOwner: options.expectedOwner }),
      });
      if (!mounted.current || token !== request.current) return;
      setRefreshingServers((current) => ({ ...current, [serverName]: false }));
      setSnapshots((current) => ({ ...current, [serverName]: snapshot }));
      if (snapshot.profilesUnavailable) {
        setSnapshotErrors((current) => ({
          ...current,
          [serverName]: t('webDashboard.plugins.signIn.profilesFailed', 'Environments could not be read. Try again.'),
        }));
        return;
      }
      setLastReadLabels((current) => ({
        ...current,
        [serverName]: t('webDashboard.plugins.envAuth.refreshedAutomatically', 'Refreshed automatically'),
      }));
    },
    [targetId, pluginName, t],
  );

  const refreshAll = useCallback(async () => {
    if (targetId === undefined || !mounted.current) return;
    const servers = serverKey ? serverKey.split('\0') : [];
    if (servers.length === 0) return;
    const token = ++request.current;
    setRefreshingServers(Object.fromEntries(servers.map((serverName) => [serverName, true])));
    setSnapshotErrors({});
    setSignInError(undefined);
    const results = await Promise.all(
      servers.map(async (serverName) => ({
        serverName,
        snapshot: await readPluginEnvironmentAuthSnapshot({
          repositoryId: targetId,
          pluginName,
          serverName,
        }),
      })),
    );
    if (!mounted.current || token !== request.current) return;
    setRefreshingServers({});
    const nextSnapshots: Record<string, PluginEnvironmentAuthSnapshot> = {};
    const nextErrors: Record<string, string | undefined> = {};
    const nextLabels: Record<string, string> = {};
    for (const { serverName, snapshot } of results) {
      nextSnapshots[serverName] = snapshot;
      if (snapshot.profilesUnavailable) {
        nextErrors[serverName] = t(
          'webDashboard.plugins.signIn.profilesFailed',
          'Environments could not be read. Try again.',
        );
      } else {
        nextLabels[serverName] = t('webDashboard.plugins.envAuth.refreshedAutomatically', 'Refreshed automatically');
      }
    }
    setSnapshots((current) => ({ ...current, ...nextSnapshots }));
    setSnapshotErrors((current) => ({ ...current, ...nextErrors }));
    setLastReadLabels((current) => ({ ...current, ...nextLabels }));
  }, [targetId, pluginName, serverKey, t]);

  useEffect(() => {
    if (unavailable) {
      needsCatalog.current = true;
      request.current++;
      setDefaultConfirm(undefined);
      setFlow(undefined);
      setServerBusy(undefined);
      setCheckingTarget(undefined);
      setRefreshingServers({});
      setSignInError(undefined);
    }
    if (!showServers || !needsCatalog.current || targetId === undefined) return;
    needsCatalog.current = false;
    // Read-only automatic refresh per environment. Never contacts providers automatically.
    void refreshAll();
  }, [showServers, refreshAll, unavailable, targetId]);

  // Only one sign-in can be active. A late response must match the complete destination.
  const receive = useCallback(
    (read: Awaited<ReturnType<typeof readMcpSignIn>>, server: string, environmentId: string, id?: string) => {
      if (
        !read.ok ||
        read.value.serverName !== server ||
        read.value.repositoryId !== targetId ||
        read.value.environmentId !== environmentId ||
        (id !== undefined && read.value.id !== id)
      ) {
        if (read.missing) {
          setFlow(undefined);
          setDefaultConfirm(undefined);
        }
        setSignInError(
          read.ok
            ? t('webDashboard.plugins.signIn.changed', 'Po could not verify this sign-in. Try again.')
            : read.error,
        );
        return;
      }
      setSignInError(undefined);
      const next = read.value;
      if (next.status !== 'completed' && !SIGN_IN_ENDED.has(next.status)) {
        setFlow(next);
        return;
      }
      setFlow(undefined);
      setDefaultConfirm(undefined);
      if (next.status === 'completed') {
        void refreshServer(server);
      } else if (next.status !== 'cancelled') {
        setSignInError(
          next.error ?? t('webDashboard.plugins.external.signInEnded', 'The sign-in for {server} ended.', { server }),
        );
      }
    },
    [targetId, refreshServer, t],
  );

  useEffect(() => {
    if (!flow || targetId === undefined || unavailable || serverBusy !== undefined) return;
    let current = true;
    const token = request.current;
    let polling = false;
    const timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      const read = await readMcpSignIn(targetId, flow.id);
      polling = false;
      if (current && request.current === token) {
        receive(read, flow.serverName, flow.environmentId, flow.id);
      }
    }, SIGN_IN_POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [flow, targetId, unavailable, serverBusy, receive]);

  const changing = useRef(false);
  if (plugin === undefined) return null;
  const anyRefreshing = Object.values(refreshingServers).some(Boolean);
  const locked =
    unavailable ||
    busy ||
    deleting ||
    keySaving ||
    serverBusy !== undefined ||
    checkingTarget !== undefined ||
    defaultConfirm !== undefined;

  /** po-domain writes in order; each answers with the whole view, and the first refusal stops the rest. */
  const change = async (steps: readonly Step[]) => {
    if (locked || changing.current) return;
    changing.current = true;
    setBusy(true);
    setError(undefined);
    for (const [route, body] of steps) {
      const result = await changeExternalPlugin(route, body, domainWorkspace);
      if (!mounted.current) return;
      if (!result.ok) {
        setError(result.error);
        break;
      }
      onView(result.value);
    }
    changing.current = false;
    setBusy(false);
  };

  const name = plugin.name;
  const turnOn: Step = ['toggle', { plugin: name, enabled: true }];
  const canDelete = plugin.deletable === true && scope.kind === 'host';
  const removePlugin = async () => {
    if (!canDelete || locked || changing.current) return;
    changing.current = true;
    setDeleting(true);
    setError(undefined);
    const result = await changeExternalPlugin('deletePlugin', { plugin: name });
    if (!mounted.current) return;
    changing.current = false;
    setDeleting(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onView(result.value);
    onBack();
  };

  const markServerOwnerChanged = (serverName: string, message: string) => {
    setKeyFor(undefined);
    setDefaultConfirm(undefined);
    setFlow(undefined);
    setSnapshots((current) => {
      const existing = current[serverName];
      if (!existing) return current;
      const unavailableRows: ServerEnvironmentAuth[] = existing.environments.map((item) => ({
        ...item,
        savedAuth: {
          state: 'unavailable',
          label: t('webDashboard.plugins.signIn.unavailable', 'Unavailable'),
        },
        connection: { state: 'not-checked', missingKeys: [] },
        account: { kind: 'none' },
        oauthEligible: false,
        ownerVerified: false,
        canCheck: false,
      }));
      return {
        ...current,
        [serverName]: { ...existing, environments: unavailableRows },
      };
    });
    setSnapshotErrors((current) => ({ ...current, [serverName]: message }));
  };

  const changedOwner = (serverName: string, partial: boolean) => {
    markServerOwnerChanged(
      serverName,
      partial
        ? t(
            'webDashboard.plugins.external.ownerChangedPartial',
            'This server changed. Earlier keys were saved, but the remaining keys were not. Refresh and check this server again before continuing.',
          )
        : t(
            'webDashboard.plugins.envAuth.ownerChangedNothingSaved',
            'This server changed. Nothing was saved. Refresh and check this server again before continuing.',
          ),
    );
  };

  const checkEnvironment = async (serverName: string, environmentId: string) => {
    const entry = snapshots[serverName]?.environments.find((item) => item.environment.id === environmentId);
    if (
      targetId === undefined ||
      locked ||
      changing.current ||
      !entry ||
      !entry.canCheck ||
      !entry.ownerVerified ||
      !entry.pluginOwner
    ) {
      return;
    }
    const token = ++request.current;
    changing.current = true;
    setCheckingTarget({ serverName, environmentId });
    setSnapshotErrors((current) => ({ ...current, [serverName]: undefined }));
    setSignInError(undefined);
    const result = await checkPluginServerEnvironment({
      repositoryId: targetId,
      environment: { id: entry.environment.id, label: entry.environment.label },
      serverName,
      expectedPluginOwner: entry.pluginOwner,
    });
    changing.current = false;
    if (!mounted.current || token !== request.current) return;
    setCheckingTarget(undefined);
    if (!result.ok) {
      if (result.ownerChanged) {
        markServerOwnerChanged(
          serverName,
          t(
            'webDashboard.plugins.envAuth.ownerChanged',
            'This server changed. Refresh and check this server again before continuing.',
          ),
        );
      } else {
        setSnapshotErrors((current) => ({ ...current, [serverName]: result.error }));
      }
      return;
    }
    setSnapshots((current) => {
      const existing = current[serverName];
      if (!existing) return current;
      return {
        ...current,
        [serverName]: {
          ...existing,
          environments: existing.environments.map((item) =>
            item.environment.id === environmentId ? result.value : item,
          ),
        },
      };
    });
    setLastReadLabels((current) => ({
      ...current,
      [serverName]: t('webDashboard.plugins.envAuth.checkedEnvironment', 'Checked {environment}', {
        environment: entry.environment.label,
      }),
    }));
  };

  const startSignInForEnvironment = async (serverName: string, owner: McpPluginOwner, environmentId: string) => {
    if (
      targetId === undefined ||
      unavailable ||
      serverBusy !== undefined ||
      checkingTarget !== undefined ||
      changing.current ||
      flow
    ) {
      return;
    }
    const token = ++request.current;
    changing.current = true;
    setServerBusy(serverName);
    setSignInError(undefined);
    const started = await startMcpSignIn(targetId, serverName, owner, environmentId);
    changing.current = false;
    if (!mounted.current || request.current !== token) return;
    setServerBusy(undefined);
    if (!started.ok && started.ownerChanged) {
      changedOwner(serverName, false);
      return;
    }
    receive(started, serverName, environmentId);
  };

  const requestSignIn = (serverName: string, environmentId: string) => {
    const entry = snapshots[serverName]?.environments.find((item) => item.environment.id === environmentId);
    if (
      targetId === undefined ||
      locked ||
      changing.current ||
      flow ||
      snapshotErrors[serverName] ||
      !entry ||
      !entry.ownerVerified ||
      !entry.oauthEligible ||
      !entry.pluginOwner
    ) {
      return;
    }
    if (environmentId === DEFAULT_ENVIRONMENT_ID) {
      setDefaultConfirm({
        server: serverName,
        owner: entry.pluginOwner,
        targets: [
          {
            id: DEFAULT_ENVIRONMENT_ID,
            label: entry.environment.label,
            ...(entry.account.kind === 'none' ? {} : { account: entry.account.label }),
          },
        ],
      });
      return;
    }
    void startSignInForEnvironment(serverName, entry.pluginOwner, environmentId);
  };

  const cancel = async () => {
    if (targetId === undefined || unavailable || serverBusy !== undefined || changing.current) return;
    setSignInError(undefined);
    if (!flow) {
      setDefaultConfirm(undefined);
      return;
    }
    const token = ++request.current;
    changing.current = true;
    setServerBusy(flow.serverName);
    const cancelled = await readMcpSignIn(targetId, flow.id, true);
    changing.current = false;
    if (!mounted.current || request.current !== token) return;
    setServerBusy(undefined);
    receive(cancelled, flow.serverName, flow.environmentId, flow.id);
  };

  const saveKeys = async (values: Readonly<Record<string, string>>) => {
    if (targetId === undefined || !keyFor?.pluginOwner || locked || changing.current) return;
    const selected = snapshotsRef.current[keyFor.name]?.environments.find(
      (item) => item.environment.id === keyFor.environmentId,
    );
    if (
      !selected?.ownerVerified ||
      selected.pluginOwner?.pluginId !== keyFor.pluginOwner.pluginId ||
      selected.pluginOwner.pluginName !== keyFor.pluginOwner.pluginName
    ) {
      changedOwner(keyFor.name, false);
      return;
    }
    changing.current = true;
    setKeySaving(true);
    setKeyError(undefined);
    let partial = false;
    for (const [key, value] of Object.entries(values)) {
      const saved = await saveMcpKey(targetId, keyFor.name, key, value, keyFor.pluginOwner, keyFor.environmentId);
      if (!mounted.current) return;
      if (!saved.ok) {
        if (saved.ownerChanged) {
          changedOwner(keyFor.name, partial);
        } else if (partial) {
          const failedServer = keyFor.name;
          setKeyFor(undefined);
          setSnapshotErrors((current) => ({
            ...current,
            [failedServer]: t(
              'webDashboard.plugins.external.partialKeys',
              'Earlier keys were saved. Check this server before retrying. {error}',
              { error: saved.error },
            ),
          }));
        } else {
          setKeyError(saved.error);
        }
        changing.current = false;
        setKeySaving(false);
        return;
      }
      partial = true;
    }
    const updatedServer = keyFor.name;
    changing.current = false;
    setKeySaving(false);
    setKeyFor(undefined);
    await refreshServer(updatedServer);
  };

  const rows: ExternalServerRow[] = mcpServers.map((serverName) => {
    const snap = snapshots[serverName];
    const verified = snap?.environments.find((item) => item.ownerVerified);
    return {
      name: serverName,
      status: verified?.connection.state ?? 'not-checked',
      missingKeys: verified?.connection.missingKeys ?? [],
      ...(verified?.oauthEligible ? { oauthEligible: true } : {}),
      ...(verified?.pluginOwner ? { pluginOwner: verified.pluginOwner } : {}),
      ...(verified?.connection.error ? { error: verified.connection.error } : {}),
      ...(flow?.serverName === serverName
        ? {
            signingIn: true,
            ...(flow.authorizationUrl === undefined ? {} : { signInUrl: flow.authorizationUrl }),
          }
        : {}),
    };
  });

  const environmentAuth: ServerEnvironmentAuthView[] = mcpServers.map((serverName) => {
    const snap = snapshots[serverName];
    const isRefreshing = refreshingServers[serverName] === true;
    const err = snapshotErrors[serverName];
    const lastLabel = lastReadLabels[serverName];
    const isSigningInHere = flow?.serverName === serverName;
    return {
      serverName,
      pluginName: name,
      ...(target?.name === undefined ? {} : { workspaceName: target.name }),
      environments: snap?.environments ?? [],
      refreshing: isRefreshing,
      ...(checkingTarget?.serverName === serverName ? { checkingEnvironmentId: checkingTarget.environmentId } : {}),
      ...(err === undefined ? {} : { error: err }),
      ...(lastLabel === undefined ? {} : { lastReadLabel: lastLabel }),
      ...(isSigningInHere ? { signingInEnvironmentId: flow.environmentId } : {}),
      ...(isSigningInHere && flow.authorizationUrl !== undefined ? { signInUrl: flow.authorizationUrl } : {}),
      signInBusy: serverBusy === serverName,
      disabled: offline || targetId === undefined || busy || deleting || keySaving || defaultConfirm !== undefined,
      onCheckEnvironment: (environmentId) => void checkEnvironment(serverName, environmentId),
      onSignInEnvironment: (environmentId) => requestSignIn(serverName, environmentId),
      onCancelSignIn: () => void cancel(),
      onAddKeyEnvironment: (environmentId) => {
        setKeyError(undefined);
        if (locked || snapshotErrors[serverName]) return;
        const entry = snapshots[serverName]?.environments.find((item) => item.environment.id === environmentId);
        if (
          !entry ||
          !entry.ownerVerified ||
          !entry.pluginOwner ||
          entry.connection.state !== 'needs-key' ||
          entry.connection.missingKeys.length === 0
        ) {
          return;
        }
        setKeyFor({
          environmentId: entry.environment.id,
          name: serverName,
          status: entry.connection.state,
          missingKeys: entry.connection.missingKeys,
          oauthEligible: entry.oauthEligible,
          pluginOwner: entry.pluginOwner,
        });
      },
      onRetry: () => {
        if (!offline && targetId !== undefined && !anyRefreshing) {
          void refreshServer(serverName);
        }
      },
    };
  });

  const serversNote =
    target === undefined
      ? t('webDashboard.plugins.external.findingWorkspace', 'Finding a workspace to check them in.')
      : target === null
        ? t(
            'webDashboard.plugins.external.openWorkspace',
            'Open a workspace to check them: Po connects servers from one.',
          )
        : t(
            'webDashboard.plugins.envAuth.workspaceScopeNote',
            'Status is read automatically per environment in {workspace}. Checking contacts only the selected server and environment.',
            { workspace: target.name },
          );

  return (
    <ExternalPluginView
      tab={tab}
      focusDomains={focusDomains}
      onTabChange={onTabChange}
      plugin={entry}
      {...(plugin.version === undefined ? {} : { version: plugin.version })}
      marketplaceUpdate={
        plugin.installed || plugin.update ? (
          <AgentPluginUpdate
            key={`${scope.host}:${scope.kind}:${domainWorkspace ?? ''}:${name}`}
            name={name}
            installed={plugin.installed}
            candidate={plugin.update}
            scopeLabel={scope.label}
            {...(domainWorkspace === undefined ? {} : { workspaceId: domainWorkspace })}
            disabled={locked}
            onView={onView}
          />
        ) : null
      }
      {...(scopeSwitch === undefined ? {} : { scopeSwitch })}
      uploaded={plugin.origin.kind === 'uploaded'}
      {...(plugin.origin.kind === 'remote' && plugin.origin.source ? { originSource: plugin.origin.source } : {})}
      missing={plugin.missing === true}
      {...(plugin.origin.kind === 'folder' && plugin.origin.path ? { savedIn: plugin.origin.path } : {})}
      skills={plugin.skills}
      hooks={plugin.hooks}
      domains={view.domains.map((domain) => domain.name)}
      inDomains={plugin.domains}
      enabled={plugin.enabled}
      scopeNote={
        scope.kind === 'host'
          ? workspace === undefined
            ? t('webDashboard.plugins.external.editingHost', 'Editing {label}.', { label: scope.label })
            : t(
                'webDashboard.plugins.external.editingHostWorkspace',
                'Editing {label}. {workspace} can keep its own.',
                {
                  label: scope.label,
                  workspace: workspace.name,
                },
              )
          : t('webDashboard.plugins.external.editingWorkspace', 'Editing {label} only; {host} keeps its own list.', {
              label: scope.label,
              host: scope.host,
            })
      }
      servers={rows}
      environmentAuth={environmentAuth}
      serversNote={serversNote}
      {...(signInError ? { signInError } : {})}
      {...(defaultConfirm
        ? {
            signIn: {
              ...defaultConfirm,
              initial: DEFAULT_ENVIRONMENT_ID,
              waiting: Boolean(flow),
              busy: serverBusy !== undefined,
              onConfirm: (environmentId) => {
                const { server, owner } = defaultConfirm;
                setDefaultConfirm(undefined);
                void startSignInForEnvironment(server, owner, environmentId);
              },
              onCancel: cancel,
            },
          }
        : {})}
      hostName={scope.host}
      scopeLabel={scope.label}
      {...(serverBusy === undefined ? {} : { serverBusy })}
      {...(error === undefined ? {} : { error })}
      busy={busy}
      locked={locked}
      offline={offline}
      canCheck={targetId !== undefined}
      canDelete={canDelete}
      removableOnHost={scope.kind === 'workspace' && plugin.origin.kind === 'uploaded'}
      deleting={deleting}
      onDelete={() => void removePlugin()}
      {...(keyFor === undefined ? {} : { keyFor })}
      keySaving={keySaving}
      {...(keyError === undefined ? {} : { keyError })}
      onBack={onBack}
      onToggleDomain={(domain, on) =>
        void change(
          on
            ? [
                ...(plugin.domains.includes(domain) ? [] : [['addToDomain', { domain, plugins: [name] }] as Step]),
                ...(plugin.enabled ? [] : [turnOn]),
              ]
            : [['removeFromDomain', { domain, plugin: name }]],
        )
      }
      onEverywhere={() =>
        void change([...plugin.domains.map((domain): Step => ['removeFromDomain', { domain, plugin: name }]), turnOn])
      }
      onTurnOff={() => void change([['toggle', { plugin: name, enabled: false }]])}
      onSignIn={(server) => {
        const firstEligible = snapshots[server]?.environments.find((item) => item.ownerVerified && item.oauthEligible);
        if (firstEligible) requestSignIn(server, firstEligible.environment.id);
      }}
      onAddKey={(server) => {
        setKeyError(undefined);
        if (locked || snapshotErrors[server]) return;
        const entry = snapshots[server]?.environments.find(
          (item) => item.ownerVerified && item.pluginOwner && item.connection.state === 'needs-key',
        );
        if (entry?.pluginOwner) {
          setKeyFor({
            environmentId: entry.environment.id,
            name: server,
            status: entry.connection.state,
            missingKeys: entry.connection.missingKeys,
            oauthEligible: entry.oauthEligible,
            pluginOwner: entry.pluginOwner,
          });
        }
      }}
      onSaveKeys={(values) => void saveKeys(values)}
      onCloseKey={() => setKeyFor(undefined)}
    />
  );
}
