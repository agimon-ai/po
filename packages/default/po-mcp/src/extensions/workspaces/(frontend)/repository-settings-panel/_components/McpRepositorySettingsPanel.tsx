import { useT } from '@agimon-ai/po-core/web';
import type { RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronRightIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ExternalLinkIcon,
  Input,
  KebabIcon,
  SettingsActions,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import type {
  McpAuthorizationStatus,
  McpRepositoryServer,
  McpRepositoryServerState,
} from '../../../../../types/webMcp';
import { mcpServerSourceSummary } from '../_lib/mcpServerSources';
import { supplyRepositorySecret, type McpRequest } from '../_lib/mcpSettingsApi';
import {
  authorizeMcpServer,
  cancelMcpFlow,
  checkMcpAuthorization,
  discoverMcpSettings,
  followMcpAuthorization,
  loadMcpSettings,
  mcpSettings,
} from '../_lib/mcpSettingsStore';
import { McpAddServerButton } from './McpAddServerButton';
import { McpCredentialTarget, useMcpEnvironments } from './McpCredentialTarget';
import { McpSavedServerMenu } from './McpSavedServerMenu';
import { GrantSummary, McpSignIn } from './McpSignIn';

const TERMINAL_AUTHORIZATION = new Set(['completed', 'failed', 'cancelled', 'expired']);

function syncReasons(reasons: readonly string[], t: ReturnType<typeof useT>): string {
  const SYNC_REASON: Readonly<Record<string, string>> = {
    'never-synced': t('mcp.ui.thisRepositoryHasNeverBeenSynced', 'this repository has never been synced'),
    'configuration-changed': t(
      'mcp.ui.theConfigurationChangedSinceTheLastSync',
      'the configuration changed since the last sync',
    ),
    'cockpit-bundle-missing': t('mcp.ui.theCockpitBundleIsMissing', 'the cockpit bundle is missing'),
    'package-apis-missing': t('mcp.ui.packageApisAreMissing', 'package APIs are missing'),
  };

  const said = reasons.map((reason) => SYNC_REASON[reason] ?? reason).join(', ');
  return t('mcp.ui.syncInstruction', '{reason}. Run po sync, then refresh.', {
    reason: said || t('mcp.ui.theLastSyncIsOutOfDate', 'the last sync is out of date'),
  });
}

function serverStates(t: ReturnType<typeof useT>) {
  const SERVER_STATE: Readonly<Record<McpRepositoryServerState, string>> = {
    'not-connected': t('mcp.ui.notConnected', 'Not connected'),
    connecting: t('mcp.ui.connecting', 'Connecting'),
    connected: t('mcp.ui.connected', 'Connected'),
    degraded: t('mcp.ui.degraded', 'Degraded'),
    'needs-auth': t('mcp.ui.needsSignIn', 'Needs sign-in'),
    failed: t('mcp.ui.failed', 'Failed'),
    closed: t('mcp.ui.closed', 'Closed'),
  };

  return SERVER_STATE;
}

function authorizationStatuses(t: ReturnType<typeof useT>) {
  const AUTHORIZATION_STATUS: Readonly<Record<McpAuthorizationStatus, string>> = {
    starting: t('mcp.ui.startingSignIn', 'Starting sign-in.'),
    waiting: t('mcp.ui.waitingForYouToFinishSigningIn', 'Waiting for you to finish signing in.'),
    completed: t('mcp.ui.signedIn', 'Signed in.'),
    failed: t('mcp.ui.signInDidnTFinish', "Sign-in didn't finish."),
    cancelled: t('mcp.ui.signInWasCancelled', 'Sign-in was cancelled.'),
    expired: t('mcp.ui.signInExpiredBeforeItFinished', 'Sign-in expired before it finished.'),
  };

  return AUTHORIZATION_STATUS;
}
function MissingSecretForm({
  repositoryId,
  serverName,
  secretName,
  profiles,
  expectedPluginOwner,
  requestWithStepUp,
  disabled,
  onSaved,
}: {
  repositoryId: string;
  serverName: string;
  secretName: string;
  profiles: ReturnType<typeof useMcpEnvironments>;
  expectedPluginOwner: McpRepositoryServer['pluginOwner'];
  requestWithStepUp: McpRequest;
  disabled: boolean;
  onSaved: () => void;
}) {
  const t = useT();
  const [environmentId, setEnvironmentId] = useState<string>();
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const inputId = `mcp-repo-secret-${serverName}-${secretName}`;

  const secretKey = `${repositoryId}\0${serverName}\0${secretName}`;
  const [prevSecretKey, setPrevSecretKey] = useState(secretKey);
  if (prevSecretKey !== secretKey) {
    setPrevSecretKey(secretKey);
    setValue('');
    setError(undefined);
  }

  const submit = async () => {
    if (!value || saving || disabled) return;
    setSaving(true);
    setError(undefined);
    const submitted = value;
    const result = await supplyRepositorySecret(requestWithStepUp, {
      repositoryId,
      serverName,
      name: secretName,
      value: submitted,
      environmentId,
      expectedPluginOwner,
    }).catch(() => ({ error: t('mcp.ui.poCouldNotSaveThatSecret', 'Po could not save that secret.') }));
    setSaving(false);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setValue((current) => (current === submitted ? '' : current));
    setEnvironmentId(undefined);
    onSaved();
  };

  return (
    <form
      data-testid={`mcp-repo-secret-${serverName}-${secretName}`}
      className="flex basis-full flex-col gap-1.5 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <McpCredentialTarget
        profiles={profiles}
        value={environmentId}
        onChange={(next) => {
          setValue('');
          setEnvironmentId(next);
          setError(undefined);
        }}
        disabled={disabled || saving}
      />
      <label htmlFor={inputId} className="text-sm text-po-text">
        <span className="font-semibold text-po-magenta">{t('mcp.ui.needsSecret', 'Needs secret')}</span>{' '}
        <span className="font-mono text-po-hi">{secretName}</span>
      </label>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={inputId}
          type="password"
          size="xs"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1"
          value={value}
          placeholder={t('mcp.ui.pasteTheValue', 'Paste the value')}
          aria-invalid={error !== undefined}
          disabled={disabled || saving}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" variant="outline" size="xs" disabled={!value || disabled || saving}>
          {saving ? t('mcp.ui.savingSecret', 'Saving...') : t('mcp.ui.saveSecret', 'Save secret')}
        </Button>
      </div>
      <p className={`text-sm ${error ? 'text-po-red' : 'text-po-dim'}`}>
        {error ?? t('mcp.ui.savedToServerVaultScopeHint', "Saved to this server's vault scope and never shown again.")}
      </p>
    </form>
  );
}

/** One server: its state and credential on the left, Authorize on the right, cached tools folded underneath. */
function ServerRow({
  server,
  request,
  profiles,
  busy,
  canAct,
  confirming,
  onAuthorize,
  repositoryId,
  requestWithStepUp,
  onChanged,
  onSecretSaved,
  onConfirm,
  onCancel,
}: {
  server: McpRepositoryServer;
  request: McpRequest;
  profiles: ReturnType<typeof useMcpEnvironments>;
  busy: boolean;
  canAct: boolean;
  confirming: boolean;
  onAuthorize: () => void;
  repositoryId: string;
  requestWithStepUp: McpRequest;
  onChanged: (message: string, removed: boolean) => void;
  onSecretSaved: () => void;
  onConfirm: (environmentId?: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [target, setTarget] = useState<string>();
  const choose = (id?: string) => {
    setTarget(id);
    onAuthorize();
  };
  const signInTrigger = useRef<HTMLButtonElement>(null);
  const toolCount = server.tools.length;
  const definedIn = mcpServerSourceSummary(server.management);
  return (
    <SettingsRow asChild className="items-start">
      <li data-testid={`mcp-server-${server.name}`}>
        <SettingsRowText className="basis-full break-words sm:basis-0">
          <SettingsRowTitle className="font-mono first-letter:normal-case">{server.name}</SettingsRowTitle>
          <SettingsRowDescription>
            {serverStates(t)[server.state]}.{' '}
            {server.credentialPresent
              ? t('mcp.ui.credentialSaved', 'Credential saved.')
              : t('mcp.ui.noCredentialSaved', 'No credential saved.')}
          </SettingsRowDescription>
          {server.signIn ? (
            <SettingsRowDescription>
              <GrantSummary grant={server.signIn.grant} />
            </SettingsRowDescription>
          ) : null}
          {definedIn === undefined ? null : (
            <SettingsRowDescription data-testid={`mcp-server-source-${server.name}`}>
              {definedIn} {server.management?.kind === 'remote' ? server.management.target : null}
            </SettingsRowDescription>
          )}
          {server.error === undefined ? null : (
            <SettingsRowDescription className="text-po-red">{server.error}</SettingsRowDescription>
          )}
        </SettingsRowText>
        {server.management?.kind === 'remote' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={!canAct}
            onClick={(event) => {
              signInTrigger.current = event.currentTarget;
              choose();
            }}
          >
            {t('mcp.account.signIn', 'Sign in for {environment}', {
              environment: t('mcp.ui.defaultEnvironment', 'Default'),
            })}
          </Button>
        ) : null}
        <McpSavedServerMenu
          name={server.name}
          management={server.management}
          repositoryId={repositoryId}
          requestWithStepUp={requestWithStepUp}
          liveRemoval
          disabled={busy}
          onChanged={onChanged}
          onAuthorize={() => {
            signInTrigger.current = null;
            choose();
          }}
          authorizeDisabled={!canAct}
        />
        {(server.missingSecrets ?? []).map((secretName) => (
          <MissingSecretForm
            profiles={profiles}
            expectedPluginOwner={server.pluginOwner}
            key={secretName}
            repositoryId={repositoryId}
            serverName={server.name}
            secretName={secretName}
            requestWithStepUp={requestWithStepUp}
            disabled={busy || !canAct}
            onSaved={onSecretSaved}
          />
        ))}
        {server.management?.kind === 'remote' && profiles?.length ? (
          <div className="flex basis-full flex-wrap gap-2">
            <p className="basis-full text-sm text-po-dim">
              {t('mcp.ui.actionOnly', 'This choice applies once and does not switch sessions.')}
            </p>
            {profiles.map((profile) => (
              <Button
                key={profile.id}
                className="max-w-full whitespace-normal break-all"
                variant="outline"
                size="sm"
                disabled={!canAct}
                onClick={(event) => {
                  signInTrigger.current = event.currentTarget;
                  choose(profile.id);
                }}
              >
                {t('mcp.account.signIn', 'Sign in for {environment}', { environment: profile.label })}
              </Button>
            ))}
          </div>
        ) : null}
        {confirming && canAct ? (
          <McpSignIn
            initialEnvironment={profiles?.find((profile) => profile.id === target)}
            request={request}
            server={server}
            requestWithStepUp={requestWithStepUp}
            repositoryId={repositoryId}
            onCancel={onCancel}
            onCloseAutoFocus={(event) => {
              if (signInTrigger.current) {
                event.preventDefault();
                signInTrigger.current.focus();
              }
            }}
            onConfirm={onConfirm}
            onRemoved={() => {
              onCancel();
              onChanged(t('mcp.ui.signInRemoved', 'Sign-in removed from Po. Provider access is unchanged.'), false);
            }}
          />
        ) : null}
        <details className="group basis-full">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-base font-medium text-po-text hover:text-po-hi [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
            {toolCount === 1
              ? t('mcp.ui.oneTool', '1 tool')
              : t('mcp.ui.tools', '{value1} tools', { value1: String(toolCount) })}
            , {server.source}
          </summary>
          <ul className="mt-3 flex flex-col gap-1.5 border-l border-po-border-soft pl-4">
            {toolCount === 0 ? (
              <li className="text-sm text-po-dim">
                {t('mcp.ui.runDiscoveryToSeeWhatThisServerOffers', 'Run discovery to see what this server offers.')}
              </li>
            ) : (
              server.tools.map((tool) => (
                <li key={tool.piName} className="flex min-w-0 items-baseline gap-3 text-base">
                  <code title={tool.piName} className="min-w-0 shrink-0 truncate font-mono text-po-hi">
                    {tool.piName}
                  </code>
                  <span className="min-w-0 truncate text-po-dim">{tool.description ?? ''}</span>
                </li>
              ))
            )}
          </ul>
        </details>
      </li>
    </SettingsRow>
  );
}

export function McpRepositorySettingsPanel({ repository, request, requestWithStepUp }: RepositorySettingsPanelProps) {
  const t = useT();
  const profiles = useMcpEnvironments(request);
  const [discoveryTarget, setDiscoveryTarget] = useState<string>();
  const state = useStore(mcpSettings);
  const [mutationNotice, setMutationNotice] = useState<string>();
  const catalogTriggerRef = useRef<HTMLButtonElement>(null);
  const [confirmDiscovery, setConfirmDiscovery] = useState(false);
  const [confirmAuthorization, setConfirmAuthorization] = useState<string | undefined>();
  const repositoryId = repository?.id;

  useEffect(() => {
    // Loading a repository's catalog is the external sync; the two resets clear the
    // confirmations that belonged to the repository being navigated away from.
    // oxlint-disable-next-line react/set-state-in-effect
    setConfirmDiscovery(false);
    setConfirmAuthorization(undefined);
    setMutationNotice(undefined);
    if (repositoryId) void loadMcpSettings(request, repositoryId);
  }, [repositoryId, request]);

  const authorization = state.repositoryId === repositoryId ? state.authorization : undefined;
  // Only the id and status decide the subscription, so the effect reads those two
  // primitives rather than the authorization object it belongs to.
  const authorizationId = authorization?.id;
  const authorizationStatus = authorization?.status;
  useEffect(() => {
    if (!repositoryId || authorizationId === undefined) return;
    if (authorizationStatus !== undefined && TERMINAL_AUTHORIZATION.has(authorizationStatus)) return;
    return followMcpAuthorization(request, repositoryId, authorizationId, () => {
      void loadMcpSettings(request, repositoryId);
    });
  }, [authorizationId, authorizationStatus, repositoryId, request]);

  if (!repository) {
    return (
      <SettingsCard data-testid="mcp-repository-settings">
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>{t('mcp.ui.noRepositoryPicked', 'No repository picked')}</SettingsRowTitle>
            <SettingsRowDescription>
              {t('mcp.ui.pickARepositoryAboveToSeeItsMcpServers', 'Pick a repository above to see its MCP servers.')}
            </SettingsRowDescription>
          </SettingsRowText>
        </SettingsRow>
      </SettingsCard>
    );
  }

  const catalog = state.repositoryId === repository.id ? state.catalog : undefined;
  const busy = state.repositoryId === repository.id ? state.busy : undefined;
  const error = state.repositoryId === repository.id ? state.error : undefined;
  const fresh = catalog?.sync.fresh === true;
  const servers = catalog?.servers ?? [];
  const dropped = catalog?.droppedServers ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-10" data-testid="mcp-repository-settings">
      {authorization ? (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{t('mcp.ui.signIn', 'Sign-in')}</SettingsSectionTitle>
          </SettingsSectionHeader>
          <SettingsCard>
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle className="font-mono first-letter:normal-case">
                  {t('mcp.ui.signInFor', 'Sign in to {server} for {environment}', {
                    server: authorization.serverName,
                    environment:
                      profiles?.find((item) => item.id === authorization.environmentId)?.label ??
                      (authorization.environmentId && authorization.environmentId !== 'default'
                        ? authorization.environmentId
                        : t('mcp.ui.defaultEnvironment', 'Default')),
                  })}
                </SettingsRowTitle>
                <SettingsRowDescription>{authorizationStatuses(t)[authorization.status]}</SettingsRowDescription>
                {!TERMINAL_AUTHORIZATION.has(authorization.status) ? (
                  <SettingsRowDescription>
                    {t('mcp.ui.cancelPreserves', 'Cancel leaves the current sign-in unchanged.')}
                  </SettingsRowDescription>
                ) : null}
                {authorization.error ? (
                  <SettingsRowDescription className="text-po-red">{authorization.error}</SettingsRowDescription>
                ) : null}
              </SettingsRowText>
              <SettingsActions>
                {authorization.authorizationUrl && !TERMINAL_AUTHORIZATION.has(authorization.status) ? (
                  <Button variant="primary" size="sm" asChild>
                    <a href={authorization.authorizationUrl} target="_blank" rel="noreferrer noopener">
                      {t('mcp.ui.openSignInPage', 'Open sign-in page')}
                      <ExternalLinkIcon aria-hidden className="size-3.5" />
                    </a>
                  </Button>
                ) : null}
                {TERMINAL_AUTHORIZATION.has(authorization.status) ? null : (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== undefined}
                      onClick={() =>
                        void checkMcpAuthorization(request, repository.id, authorization.id, () => {
                          void loadMcpSettings(request, repository.id);
                        })
                      }
                    >
                      {t('mcp.ui.checkStatus', 'Check status')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={busy === 'cancelling'}
                      disabled={busy !== undefined}
                      onClick={() => void cancelMcpFlow(requestWithStepUp, repository.id, authorization.id)}
                    >
                      {t('mcp.ui.cancel', 'Cancel')}
                    </Button>
                  </>
                )}
              </SettingsActions>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection>
        {catalog ? (
          <SettingsNote>
            {t('mcp.ui.catalogEnvironment', 'Showing credentials for {environment}.', {
              environment:
                profiles?.find((item) => item.id === state.discoveryEnvironment)?.label ??
                state.discoveryEnvironment ??
                t('mcp.ui.defaultEnvironment', 'Default'),
            })}
          </SettingsNote>
        ) : null}
        {mutationNotice ? <output className="text-sm text-po-dim">{mutationNotice}</output> : null}
        <SettingsSectionHeader>
          <div className="flex flex-col gap-0.5">
            <SettingsSectionTitle>{t('mcp.ui.serversTitle', 'MCP servers')}</SettingsSectionTitle>
            <p className="text-xs text-po-dim">
              {t(
                'mcp.ui.workspaceServersSubtitle',
                'Workspace .mcp.json overrides inherited by sessions in this workspace.',
              )}
            </p>
          </div>
          {servers.length === 0 ? null : (
            <span className="text-sm text-po-dim">
              {servers.length === 1
                ? t('mcp.ui.oneServer', '1 server')
                : t('mcp.ui.serverCount', '{value1} servers', { value1: String(servers.length) })}
            </span>
          )}
        </SettingsSectionHeader>
        <SettingsCard asChild>
          <ul>
            {servers.length === 0 ? (
              <SettingsRow asChild>
                <li>
                  <SettingsRowText>
                    <SettingsRowTitle>
                      {busy === 'loading'
                        ? t('mcp.ui.readingTheCatalog', 'Reading the catalog')
                        : t('mcp.ui.noServersYet', 'No servers yet')}
                    </SettingsRowTitle>
                    <SettingsRowDescription>
                      {busy === 'loading'
                        ? t('mcp.ui.thisTakesAMoment', 'This takes a moment.')
                        : t(
                            'mcp.ui.noneAreEnabledInThisRepositorySLastSync',
                            "None are enabled in this repository's last sync.",
                          )}
                    </SettingsRowDescription>
                  </SettingsRowText>
                </li>
              </SettingsRow>
            ) : (
              servers.map((server) => (
                <ServerRow
                  profiles={profiles}
                  request={request}
                  key={JSON.stringify([
                    repository.id,
                    state.discoveryEnvironment,
                    server.name,
                    server.management?.revision,
                  ])}
                  server={server}
                  repositoryId={repository.id}
                  requestWithStepUp={requestWithStepUp}
                  onChanged={(message, removed) => {
                    setMutationNotice(message);
                    void loadMcpSettings(request, repository.id).then(() => {
                      if (removed) catalogTriggerRef.current?.focus();
                    });
                  }}
                  onSecretSaved={() => void loadMcpSettings(request, repository.id)}
                  busy={busy !== undefined}
                  canAct={
                    fresh && !error && !busy && (!authorization || TERMINAL_AUTHORIZATION.has(authorization.status))
                  }
                  confirming={confirmAuthorization === server.name}
                  onAuthorize={() => setConfirmAuthorization(server.name)}
                  onConfirm={(environmentId) => {
                    setConfirmAuthorization(undefined);
                    void authorizeMcpServer(
                      requestWithStepUp,
                      repository.id,
                      server.name,
                      environmentId,
                      server.pluginOwner,
                    );
                  }}
                  onCancel={() => setConfirmAuthorization(undefined)}
                />
              ))
            )}
          </ul>
        </SettingsCard>
        {dropped.length === 0 ? null : (
          <SettingsNote>
            {t('mcp.ui.leftOutByPolicy', 'Left out by policy: {value1}.', { value1: dropped.join(', ') })}
          </SettingsNote>
        )}
        {catalog?.diagnostics.map((diagnostic) => (
          <SettingsNote key={diagnostic} className="text-po-red">
            {diagnostic}
          </SettingsNote>
        ))}
      </SettingsSection>
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('mcp.ui.catalog', 'Catalog')}</SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>
                {fresh
                  ? t('mcp.ui.upToDate', 'Up to date')
                  : catalog
                    ? t('mcp.ui.needsASync', 'Needs a sync')
                    : t('mcp.ui.readingTheCatalog', 'Reading the catalog')}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {fresh
                  ? t(
                      'mcp.ui.poReadsTheCachedCatalogOnThisMachineDiscovery',
                      'Po reads the cached catalog on this machine. Discovery contacts each configured server.',
                    )
                  : catalog
                    ? syncReasons(catalog.sync.reasons, t)
                    : t('mcp.ui.readingWhatTheLastSyncRecorded', 'Reading what the last sync recorded.')}
              </SettingsRowDescription>
            </SettingsRowText>
            <McpAddServerButton
              key={repository.id}
              request={request}
              scope="repository"
              repositoryId={repository.id}
              targets={catalog?.targets}
              existingNames={servers.map((server) => server.name)}
              requestWithStepUp={requestWithStepUp}
              disabled={busy !== undefined}
              onAdded={() => void loadMcpSettings(request, repository.id)}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                catalogTriggerRef.current?.focus();
              }}
              renderTrigger={(onAdd) => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      ref={catalogTriggerRef}
                      variant="ghost"
                      size="icon"
                      aria-label={t('mcp.ui.catalogActions', 'Catalog actions')}
                      title={t('mcp.ui.catalogActions', 'Catalog actions')}
                      disabled={busy !== undefined}
                    >
                      <KebabIcon aria-hidden className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      disabled={busy !== undefined}
                      onSelect={() => void loadMcpSettings(request, repository.id)}
                    >
                      {t('mcp.ui.refresh', 'Refresh')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={busy !== undefined || !fresh || confirmDiscovery}
                      onSelect={() => {
                        setDiscoveryTarget(undefined);
                        setConfirmDiscovery(true);
                      }}
                    >
                      {t('mcp.ui.discoverServers', 'Discover servers')}
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={busy !== undefined} onSelect={onAdd}>
                      {t('mcp.ui.addServer', 'Add server')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            />
          </SettingsRow>
          {confirmDiscovery ? (
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle>{t('mcp.ui.discoverServersNow', 'Discover servers now?')}</SettingsRowTitle>
                <SettingsRowDescription>
                  {t(
                    'mcp.ui.discoveryStartsTheConfiguredProcessesAndContactsRemoteMcp',
                    'Discovery starts the configured processes and contacts remote MCP servers.',
                  )}
                </SettingsRowDescription>
              </SettingsRowText>
              <McpCredentialTarget
                profiles={profiles}
                value={discoveryTarget}
                onChange={setDiscoveryTarget}
                disabled={!!busy}
              />{' '}
              <SettingsActions>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy !== undefined}
                  onClick={() => {
                    setConfirmDiscovery(false);
                    void discoverMcpSettings(requestWithStepUp, repository.id, discoveryTarget);
                  }}
                >
                  {t('mcp.ui.discover', 'Discover')}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmDiscovery(false)}>
                  {t('mcp.ui.cancel', 'Cancel')}
                </Button>
              </SettingsActions>
            </SettingsRow>
          ) : null}
          {error === undefined ? null : (
            <SettingsRow role="alert">
              <SettingsRowText>
                <SettingsRowTitle>
                  {t('mcp.ui.poCouldnTFinishThatJustNow', "Po couldn't finish that just now")}
                </SettingsRowTitle>
                <SettingsRowDescription>{error}</SettingsRowDescription>
              </SettingsRowText>
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== undefined}
                onClick={() => void loadMcpSettings(request, repository.id)}
              >
                {t('mcp.ui.tryAgain', 'Try again')}
              </Button>
            </SettingsRow>
          )}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
