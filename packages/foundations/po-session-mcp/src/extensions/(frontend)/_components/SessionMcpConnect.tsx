import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  KebabIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Switch,
  Spinner,
} from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useCallback, useEffect, useRef, useState } from 'react';

import { sessionMcpRemoteAccessActionSlot } from '../../../types/remoteAccessAction';
import type {
  CreatedSessionMcpClient,
  SessionMcpClient,
  SessionMcpConfig,
  SessionMcpServer,
} from '../../../types/sessionMcp';
import {
  createSessionMcpClient,
  createSessionMcpServer,
  listSessionMcpClients,
  listSessionMcpServers,
  readSessionMcpConfig,
  revokeSessionMcpClient,
} from '../_lib/sessionMcpApi';
import { useUiState } from '../_lib/uiState';
import { MoveStableServerSection } from './MoveStableServerSection';

const TOOL_PREFIX_RE = /^[a-z0-9]+(_[a-z0-9]+)*$/;
const TOOL_PREFIX_MAX = 24;

type AuthMethod = 'url_token' | 'api_key' | 'oauth';
type CopyState = 'idle' | 'copied' | 'failed';

const AUTH_METHOD_LABEL = (t: ReturnType<typeof useT>): Readonly<Record<string, string>> => {
  return {
    url_token: t('sessionMcp.ui.signedURL', 'Signed URL'),
    api_key: t('sessionMcp.ui.apiKey', 'API key'),
    client_secret_post: t('sessionMcp.ui.oauth', 'OAuth'),
  };
};

function exactHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.hash === '';
  } catch {
    return false;
  }
}

function withoutCredential(client: CreatedSessionMcpClient): SessionMcpClient {
  const {
    clientSecret: _clientSecret,
    connectionUrl: _connectionUrl,
    mcpAppConnectionUrl: _mcpAppConnectionUrl,
    ...metadata
  } = client;
  return metadata;
}

/** One copyable value as a settings row: the label and value on the left, the copy button on the right. */
function CopyValue({ label, value, testId }: { label: string; value: string; testId: string }) {
  const t = useT();
  const [state, setState] = useState<CopyState>('idle');

  useEffect(() => {
    setState('idle');
  }, [value]);

  useEffect(() => {
    if (state !== 'copied') return;
    const timer = window.setTimeout(() => setState('idle'), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy(): Promise<void> {
    if (navigator.clipboard === undefined) {
      setState('failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('failed');
    }
  }

  return (
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>{label}</SettingsRowTitle>
        <code className="break-all font-mono text-sm text-po-text" data-testid={testId}>
          {value}
        </code>
        <output aria-live="polite" className="text-sm text-po-dim empty:hidden">
          {state === 'failed'
            ? t(
                'sessionMcp.ui.copyingWasBlockedSelectTheValueAboveTo',
                'Copying was blocked. Select the value above to copy it by hand.',
              )
            : ''}
          {state === 'copied' ? t('sessionMcp.ui.copied_cbd32', '{value1} copied.', { value1: label }) : ''}
        </output>
      </SettingsRowText>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid={`${testId}-copy`}
        aria-label={t('sessionMcp.ui.copy', 'Copy {value1}', { value1: label })}
        onClick={() => void copy()}
      >
        {state === 'copied' ? t('sessionMcp.ui.copied_8e3df', 'Copied') : t('sessionMcp.ui.copy_af74f', 'Copy')}
      </Button>
    </SettingsRow>
  );
}

type ConnectTarget = { sessionId: string; workspaceId: string } | null;
const CONNECT_TARGET = 'session-mcp/connect';

/** The session menu's way in. The menu closes on select, so the dialog lives in the overlay. */
export function SessionMcpMenuItem({ sessionContext }: WebPluginSlotProps) {
  const t = useT();
  const [, setTarget] = useUiState<ConnectTarget>(CONNECT_TARGET, null);
  const workspaceId = sessionContext?.workspaceId;
  // ponytail: the browser fetch reaches the default host only, so a linked host's session (`<host>/<id>`) gets no item until the call can name its host.
  if (sessionContext === undefined || workspaceId === undefined || sessionContext.sessionId.includes('/')) return null;
  return (
    <DropdownMenuItem
      data-testid={`session-mcp-open-${sessionContext.sessionId}`}
      onSelect={() => setTarget({ sessionId: sessionContext.sessionId, workspaceId })}
    >
      {t('sessionMcp.ui.connectMCP', 'Connect MCP…')}
    </DropdownMenuItem>
  );
}

/** The dialog for the session the menu named. Closing unmounts it, which drops any one-time credential. */
export function SessionMcpConnectOverlay(props: Partial<WebPluginSlotProps> = {}) {
  const [target, setTarget] = useUiState<ConnectTarget>(CONNECT_TARGET, null);
  if (target === null) return null;
  return (
    <SessionMcpConnectFor
      key={`${target.workspaceId}\u0000${target.sessionId}`}
      sessionId={target.sessionId}
      workspaceId={target.workspaceId}
      slotData={props.slotData}
      listSessions={props.listSessions}
      openSession={props.openSession}
      onClose={() => setTarget(null)}
    />
  );
}

function RemoteControlOff({
  workspaceId,
  sessionId,
  slotData,
  onAfterOpen,
}: {
  workspaceId: string;
  sessionId: string;
  slotData?: WebPluginSlotProps['slotData'];
  onAfterOpen: (originalWorkspaceId: string, originalSessionId: string) => Promise<void>;
}) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const targetRef = useRef({ workspaceId, sessionId });
  targetRef.current = { workspaceId, sessionId };
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const action = slotData?.(sessionMcpRemoteAccessActionSlot)[0]?.data;

  async function handleOpen(): Promise<void> {
    if (!action || opening) return;
    const snapWorkspace = workspaceId;
    const snapSession = sessionId;
    setOpening(true);
    try {
      await action.open();
      if (!mountedRef.current) return;
      if (targetRef.current.workspaceId !== snapWorkspace || targetRef.current.sessionId !== snapSession) return;
      triggerRef.current?.focus();
      await onAfterOpen(snapWorkspace, snapSession);
    } finally {
      if (mountedRef.current) setOpening(false);
    }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="session-mcp-remote-off">
      <SettingsNote>
        {t(
          'sessionMcp.ui.turnOnRemoteControlWithAPublicHTTPS',
          'Turn on remote control with a public HTTPS address first. Clients connect through it.',
        )}
      </SettingsNote>
      {action ? (
        <div>
          <Button
            ref={triggerRef}
            type="button"
            variant="outline"
            size="sm"
            disabled={opening}
            data-testid="session-mcp-open-remote-access"
            onClick={() => void handleOpen()}
          >
            {action.label}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-po-dim" data-testid="session-mcp-remote-fallback">
          {t('sessionMcp.ui.openRemoteAccessFromHostRail', 'Open Remote Access from the host rail.')}
        </p>
      )}
    </div>
  );
}

function SessionMcpConnectFor({
  sessionId,
  workspaceId,
  slotData,
  listSessions,
  openSession,
  onClose,
}: {
  sessionId: string;
  workspaceId: string;
  slotData?: WebPluginSlotProps['slotData'];
  listSessions?: WebPluginSlotProps['listSessions'];
  openSession?: WebPluginSlotProps['openSession'];
  onClose: () => void;
}) {
  const t = useT();
  // Technical examples stay literal, not translated UI prose.
  const callbackExample = 'https://chatgpt.com/connector/oauth/…';
  const toolNameExample = 'prefix_bash';
  // Over a paired device the host refuses new clients, so the dialog offers only revocation.
  const remoteCaller = browserTransport.active();
  const [config, setConfig] = useState<SessionMcpConfig>();
  const [clients, setClients] = useState<SessionMcpClient[]>([]);
  const [servers, setServers] = useState<SessionMcpServer[]>([]);
  const [clientName, setClientName] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [toolPrefix, setToolPrefix] = useState('');
  const [authMethod, setAuthMethod] = useState<AuthMethod>('url_token');
  // A one-time credential lives only in this mounted dialog, so it never replays on a later visit.
  const [created, setCreated] = useState<CreatedSessionMcpClient>();
  const [loading, setLoading] = useState(false);
  const [separate, setSeparate] = useState(false);
  const [creatingClient, setCreatingClient] = useState(false);
  const [creatingServer, setCreatingServer] = useState(false);
  const [revokingClientId, setRevokingClientId] = useState<string>();
  const [confirmRevokeClient, setConfirmRevokeClient] = useState<SessionMcpClient>();
  const [error, setError] = useState<string>();
  const [movingServerId, setMovingServerId] = useState<string>();
  const [moveNotice, setMoveNotice] = useState<string>();
  const anyBusy = creatingClient || creatingServer || revokingClientId !== undefined;

  const refreshState = useCallback(
    async (isActive?: () => boolean): Promise<void> => {
      const [configResult, clientsResult, serversResult] = await Promise.all([
        readSessionMcpConfig(workspaceId, sessionId),
        listSessionMcpClients(workspaceId, sessionId),
        remoteCaller
          ? Promise.resolve({ servers: [] as SessionMcpServer[] })
          : listSessionMcpServers(workspaceId, sessionId),
      ]);
      if (isActive && !isActive()) return;
      if ('error' in configResult) {
        setConfig(undefined);
        setError(configResult.error);
      } else {
        setConfig(configResult.config);
        setError(undefined);
      }
      if ('error' in clientsResult) setError((previous) => previous ?? clientsResult.error);
      else setClients(clientsResult.clients);
      if (!('error' in serversResult)) setServers(serversResult.servers);
    },
    [workspaceId, sessionId, remoteCaller],
  );

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(undefined);
    setCreated(undefined);
    setMovingServerId(undefined);
    setMoveNotice(undefined);
    setConfirmRevokeClient(undefined);
    void refreshState(() => current).then(() => {
      if (current) setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [refreshState]);

  const activeServer = servers[0];
  const trimmedPrefix = toolPrefix.trim();
  const invalidPrefix =
    trimmedPrefix !== '' && (trimmedPrefix.length > TOOL_PREFIX_MAX || !TOOL_PREFIX_RE.test(trimmedPrefix));
  const invalidCallback = authMethod === 'oauth' && redirectUri !== '' && !exactHttpsUrl(redirectUri);
  const canCreate =
    !remoteCaller &&
    config !== undefined &&
    !invalidPrefix &&
    (authMethod !== 'oauth' || exactHttpsUrl(redirectUri)) &&
    !creatingClient;

  async function ensureStableServer(): Promise<void> {
    if (remoteCaller || creatingServer) return;
    setCreatingServer(true);
    setError(undefined);
    const result = await createSessionMcpServer(workspaceId, sessionId);
    setCreatingServer(false);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setServers((current) => [result.server, ...current.filter((item) => item.serverId !== result.server.serverId)]);
  }

  async function createClient(): Promise<void> {
    if (!canCreate) return;
    setCreatingClient(true);
    setError(undefined);
    const trimmedName = clientName.trim();
    const naming = {
      ...(trimmedPrefix === '' ? {} : { toolPrefix: trimmedPrefix }),
      ...(trimmedName === '' ? {} : { name: trimmedName }),
    };
    const routing = separate ? 'conversation' : 'single_session';
    const serverBinding = activeServer === undefined ? {} : { serverId: activeServer.serverId };
    const result = await createSessionMcpClient(
      workspaceId,
      sessionId,
      authMethod === 'oauth'
        ? { redirectUri: redirectUri.trim(), scope: 'session', routing, ...naming, ...serverBinding }
        : { authMethod, scope: 'session', routing, ...naming, ...serverBinding },
    );
    setCreatingClient(false);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setCreated(result.client);
    setClients((current) => [withoutCredential(result.client), ...current]);
    setClientName('');
    setRedirectUri('');
    setToolPrefix('');
  }

  async function revoke(clientId: string): Promise<void> {
    if (revokingClientId !== undefined) return;
    setRevokingClientId(clientId);
    setError(undefined);
    const result = await revokeSessionMcpClient(workspaceId, sessionId, clientId);
    setRevokingClientId(undefined);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setConfirmRevokeClient(undefined);
    setClients((current) => current.filter((client) => client.clientId !== clientId));
    if (created?.clientId === clientId) setCreated(undefined);
  }

  const count = clients.length;
  return (
    <>
      <Dialog open onOpenChange={(next) => !next && !anyBusy && onClose()}>
        <DialogContent width="lg" data-testid="session-mcp-dialog">
          <DialogHeader dismissible={!anyBusy} closeLabel={t('sessionMcp.ui.closeConnectMCP', 'Close Connect MCP')}>
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle>{t('sessionMcp.ui.connectAnMCPClient', 'Connect an MCP client')}</DialogTitle>
              <DialogDescription>
                {t(
                  'sessionMcp.ui.letChatGPTOrAnotherMCPClientWorkInside',
                  'Let ChatGPT or another MCP client work inside this session.',
                )}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="gap-6">
            {loading && config === undefined ? (
              <output className="flex items-center gap-2 text-sm text-po-dim">
                <Spinner
                  label={t('sessionMcp.ui.readingTheSessionMCPConnection', 'Reading the session MCP connection')}
                />
                {t('sessionMcp.ui.readingTheConnection', 'Reading the connection…')}
              </output>
            ) : config === undefined ? (
              error === undefined ? (
                <RemoteControlOff
                  workspaceId={workspaceId}
                  sessionId={sessionId}
                  slotData={slotData}
                  onAfterOpen={async (origWs, origSess) => {
                    if (origWs === workspaceId && origSess === sessionId) {
                      await refreshState();
                    }
                  }}
                />
              ) : null
            ) : (
              <>
                {!remoteCaller ? (
                  <section className="flex flex-col gap-3" data-testid="session-mcp-create">
                    <h3 className="text-lg font-semibold text-po-hi">
                      {t('sessionMcp.ui.connectAClient', 'Connect a client')}
                    </h3>
                    <SettingsCard>
                      <SettingsRow>
                        <SettingsRowText>
                          <SettingsRowTitle id="session-mcp-auth-method-label">
                            {t('sessionMcp.ui.signInMethod', 'Sign-in method')}
                          </SettingsRowTitle>
                          <SettingsRowDescription>
                            {t('sessionMcp.ui.aSignedURLIsSimplestForChatGPT', 'A signed URL is simplest for ChatGPT.')}
                          </SettingsRowDescription>
                        </SettingsRowText>
                        <Select value={authMethod} onValueChange={(value) => setAuthMethod(value as AuthMethod)}>
                          <SelectTrigger
                            data-testid="session-mcp-auth-method"
                            aria-labelledby="session-mcp-auth-method-label"
                            className="w-full sm:w-56"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="url_token">
                              {t('sessionMcp.ui.signedURLJWT', 'Signed URL (JWT)')}
                            </SelectItem>
                            <SelectItem value="api_key">
                              {t('sessionMcp.ui.apiKeyBearer', 'API key (Bearer)')}
                            </SelectItem>
                            <SelectItem value="oauth">
                              {t('sessionMcp.ui.oauthCallbackRequired', 'OAuth (callback required)')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </SettingsRow>
                      <SettingsRow>
                        <SettingsRowText>
                          <SettingsRowTitle>
                            <label htmlFor="session-mcp-client-name">
                              {t('sessionMcp.ui.clientNameOptional', 'Client name (optional)')}
                            </label>
                          </SettingsRowTitle>
                          <SettingsRowDescription>
                            {t('sessionMcp.ui.clientNameHelp', 'Label to identify this connection later.')}
                          </SettingsRowDescription>
                        </SettingsRowText>
                        <Input
                          id="session-mcp-client-name"
                          data-testid="session-mcp-client-name"
                          value={clientName}
                          maxLength={80}
                          placeholder={t('sessionMcp.ui.clientNamePlaceholder', 'e.g. Claude Desktop')}
                          onChange={(event) => setClientName(event.target.value)}
                          className="w-full text-sm sm:w-56"
                        />
                      </SettingsRow>
                      {authMethod === 'oauth' ? (
                        <SettingsRow>
                          <SettingsRowText>
                            <SettingsRowTitle>
                              <label htmlFor="session-mcp-callback">
                                {t('sessionMcp.ui.redirectURL', 'Redirect URL')}
                              </label>
                            </SettingsRowTitle>
                            <SettingsRowDescription id="session-mcp-callback-help">
                              {invalidCallback ? (
                                <span className="text-po-red">
                                  {t(
                                    'sessionMcp.ui.useAnAbsoluteHTTPSURLWithoutCredentialsOr',
                                    'Use an absolute HTTPS URL without credentials or a fragment.',
                                  )}
                                </span>
                              ) : (
                                t('sessionMcp.ui.copyItFromYourOAuthClient', 'Copy it from your OAuth client.')
                              )}
                            </SettingsRowDescription>
                          </SettingsRowText>
                          <Input
                            id="session-mcp-callback"
                            data-testid="session-mcp-callback"
                            type="url"
                            value={redirectUri}
                            placeholder={callbackExample}
                            aria-invalid={invalidCallback}
                            aria-describedby="session-mcp-callback-help"
                            spellCheck={false}
                            onChange={(event) => setRedirectUri(event.target.value)}
                            className="w-full font-mono text-sm sm:w-56"
                          />
                        </SettingsRow>
                      ) : null}
                      <SettingsRow>
                        <SettingsRowText>
                          <SettingsRowTitle>
                            <label htmlFor="session-mcp-tool-prefix">
                              {t('sessionMcp.ui.toolPrefix', 'Tool prefix')}
                            </label>
                          </SettingsRowTitle>
                          <SettingsRowDescription id="session-mcp-tool-prefix-help">
                            {invalidPrefix ? (
                              <span className="text-po-red">
                                {t(
                                  'sessionMcp.ui.toolPrefixInvalid',
                                  'Use lowercase letters, numbers, and single underscores (max 24 chars).',
                                )}
                              </span>
                            ) : (
                              <>
                                {t('sessionMcp.ui.toolsAppearAs', 'Tools appear as')}{' '}
                                <code className="font-mono">{toolNameExample}</code>.
                              </>
                            )}
                          </SettingsRowDescription>
                        </SettingsRowText>
                        <Input
                          id="session-mcp-tool-prefix"
                          data-testid="session-mcp-tool-prefix"
                          value={toolPrefix}
                          placeholder={t('sessionMcp.ui.theSessionName', 'The session name')}
                          autoComplete="off"
                          spellCheck={false}
                          aria-invalid={invalidPrefix}
                          aria-describedby="session-mcp-tool-prefix-help"
                          onChange={(event) => setToolPrefix(event.target.value)}
                          className="w-full font-mono text-sm sm:w-56"
                        />
                      </SettingsRow>
                      <SettingsRow>
                        <SettingsRowText>
                          <SettingsRowTitle>
                            <label htmlFor="session-mcp-routing-switch">
                              {t('sessionMcp.ui.separateSessionPerConversation', 'Separate session per conversation')}
                            </label>
                          </SettingsRowTitle>
                          <SettingsRowDescription id="session-mcp-routing-description">
                            {separate
                              ? t(
                                  'sessionMcp.ui.conversationRouting',
                                  'Requires a valid conversation ID from the client and runs each conversation in its own Po session. Calls without a valid conversation ID are rejected.',
                                )
                              : t(
                                  'sessionMcp.ui.singleSessionRouting',
                                  'All tool calls run in this Po session, even when the client sends a conversation ID.',
                                )}
                          </SettingsRowDescription>
                        </SettingsRowText>
                        <Switch
                          id="session-mcp-routing-switch"
                          data-testid="session-mcp-routing"
                          aria-describedby="session-mcp-routing-description"
                          checked={separate}
                          onCheckedChange={setSeparate}
                        />
                      </SettingsRow>
                    </SettingsCard>
                    <Button
                      data-testid="session-mcp-create-button"
                      variant={canCreate ? 'primary' : 'outline'}
                      className="self-end"
                      loading={creatingClient}
                      disabled={!canCreate}
                      onClick={() => void createClient()}
                    >
                      {authMethod === 'url_token'
                        ? t('sessionMcp.ui.createSignedURL', 'Create signed URL')
                        : authMethod === 'api_key'
                          ? t('sessionMcp.ui.createAPIKey', 'Create API key')
                          : t('sessionMcp.ui.createOAuthClient', 'Create OAuth client')}
                    </Button>
                  </section>
                ) : null}

                <SettingsCard className="shrink-0">
                  {authMethod === 'url_token' ? (
                    <details data-testid="session-mcp-direct-endpoints">
                      <summary className="cursor-pointer px-5 py-3 text-sm text-po-dim hover:text-po-hi">
                        {t(
                          'sessionMcp.ui.directEndpointsDisclosure',
                          'Direct endpoints (for API key or OAuth clients)',
                        )}
                      </summary>
                      <div className="border-t border-po-border-soft">
                        <CopyValue
                          label={t('sessionMcp.ui.mcp', 'MCP')}
                          value={activeServer?.mcpUrl ?? config.mcpUrl}
                          testId="session-mcp-url"
                        />
                        <CopyValue
                          label={t('sessionMcp.ui.mcpWithWidgets', 'MCP with widgets')}
                          value={activeServer?.mcpAppUrl ?? config.mcpAppUrl}
                          testId="session-mcp-app-url"
                        />
                      </div>
                    </details>
                  ) : (
                    <>
                      <CopyValue
                        label={t('sessionMcp.ui.mcp', 'MCP')}
                        value={activeServer?.mcpUrl ?? config.mcpUrl}
                        testId="session-mcp-url"
                      />
                      <CopyValue
                        label={t('sessionMcp.ui.mcpWithWidgets', 'MCP with widgets')}
                        value={activeServer?.mcpAppUrl ?? config.mcpAppUrl}
                        testId="session-mcp-app-url"
                      />
                    </>
                  )}
                  <SettingsRow>
                    <SettingsRowText>
                      <SettingsRowTitle>{t('sessionMcp.ui.liveSessionAccess', 'Live session access')}</SettingsRowTitle>
                      <SettingsRowDescription>
                        {t(
                          'sessionMcp.ui.liveSessionAccessSummary',
                          'New clients follow this session live tools, skills, Code Mode, and approval rules.',
                        )}
                      </SettingsRowDescription>
                    </SettingsRowText>
                    {!remoteCaller && activeServer === undefined ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={creatingServer}
                        data-testid="session-mcp-create-server"
                        onClick={() => void ensureStableServer()}
                      >
                        {t('sessionMcp.ui.createStableServer', 'Use stable URL')}
                      </Button>
                    ) : !remoteCaller && activeServer !== undefined ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={anyBusy}
                        data-testid="session-mcp-move-server-toggle"
                        onClick={() => {
                          setMovingServerId((current) =>
                            current === activeServer.serverId ? undefined : activeServer.serverId,
                          );
                        }}
                      >
                        {t('sessionMcp.ui.moveServer', 'Move server')}
                      </Button>
                    ) : null}
                  </SettingsRow>
                  {config.unavailable && config.unavailable.length > 0 ? (
                    <details data-testid="session-mcp-unavailable">
                      <summary className="cursor-pointer px-5 py-3 text-sm text-po-dim hover:text-po-hi">
                        {t('sessionMcp.ui.unavailableCapabilities', 'Local-only capabilities ({value1})', {
                          value1: String(config.unavailable.length),
                        })}
                      </summary>
                      <ul className="flex flex-col gap-2 border-t border-po-border-soft px-5 py-4 text-sm text-po-dim">
                        {config.unavailable.map((item) => (
                          <li key={`${item.kind}:${item.name}`}>
                            <span className="font-mono text-po-text">{item.name}</span>: {item.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  <details>
                    <summary className="cursor-pointer px-5 py-3 text-sm text-po-dim hover:text-po-hi">
                      {t('sessionMcp.ui.oauthEndpoints', 'OAuth endpoints')}
                    </summary>
                    <dl className="grid gap-x-6 gap-y-1 border-t border-po-border-soft px-5 py-4 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
                      <dt className="text-po-dim">{t('sessionMcp.ui.authorization', 'Authorization')}</dt>
                      <dd className="break-all font-mono text-po-text">{config.authorizationEndpoint}</dd>
                      <dt className="text-po-dim">{t('sessionMcp.ui.token', 'Token')}</dt>
                      <dd className="break-all font-mono text-po-text">{config.tokenEndpoint}</dd>
                    </dl>
                  </details>
                </SettingsCard>
              </>
            )}
            {moveNotice ? <SettingsNote data-testid="session-mcp-move-success">{moveNotice}</SettingsNote> : null}
            {!remoteCaller && movingServerId !== undefined && activeServer !== undefined ? (
              <MoveStableServerSection
                workspaceId={workspaceId}
                server={activeServer}
                listSessions={listSessions}
                openSession={openSession}
                onClose={() => setMovingServerId(undefined)}
                onMoved={async (_destId, destName) => {
                  setMoveNotice(
                    t('sessionMcp.ui.serverMoved', 'Server moved to {value1}. Its URL stayed unchanged.', {
                      value1: destName,
                    }),
                  );
                  setMovingServerId(undefined);
                  setCreated(undefined);
                  await refreshState();
                }}
              />
            ) : null}
            {error ? (
              <p role="alert" className="text-sm leading-relaxed text-po-red">
                {error}
              </p>
            ) : null}

            {created === undefined ? null : (
              <SettingsCard className="shrink-0 border-po-green/50" data-testid="session-mcp-secret">
                <SettingsRow>
                  <SettingsRowText>
                    <SettingsRowTitle>
                      {t('sessionMcp.ui.saveTheseDetailsNow', 'Save these details now')}
                    </SettingsRowTitle>
                    <SettingsRowDescription>
                      {created.tokenEndpointAuthMethod === 'url_token'
                        ? t(
                            'sessionMcp.ui.inChatGPTPasteEitherURLIntoServerURL',
                            'In ChatGPT, paste either URL into Server URL and choose no additional authentication. Treat both like a password: they are shown once and work until you revoke the client.',
                          )
                        : created.tokenEndpointAuthMethod === 'api_key'
                          ? t(
                              'sessionMcp.ui.inChatGPTChooseAPIKeyWithABearer',
                              'In ChatGPT, choose API key with a Bearer header and paste the key. It is shown once.',
                            )
                          : t(
                              'sessionMcp.ui.pasteTheClientIDAndSecretIntoYour',
                              'Paste the client ID and secret into your OAuth client and choose client_secret_post as the token endpoint auth method. The secret is shown once.',
                            )}
                    </SettingsRowDescription>
                  </SettingsRowText>
                  <Button variant="ghost" size="sm" onClick={() => setCreated(undefined)}>
                    {t('sessionMcp.ui.dismiss', 'Dismiss')}
                  </Button>
                </SettingsRow>
                {created.tokenEndpointAuthMethod === 'url_token' ? (
                  <>
                    <CopyValue
                      label={t('sessionMcp.ui.signedMCPURL', 'Signed MCP URL')}
                      value={created.connectionUrl!}
                      testId="session-mcp-created-url"
                    />
                    <CopyValue
                      label={t('sessionMcp.ui.signedMCPWithWidgetsURL', 'Signed MCP with widgets URL')}
                      value={created.mcpAppConnectionUrl!}
                      testId="session-mcp-created-app-url"
                    />
                  </>
                ) : (
                  <>
                    {created.tokenEndpointAuthMethod === 'api_key' ? null : (
                      <CopyValue
                        label={t('sessionMcp.ui.clientID', 'Client ID')}
                        value={created.clientId}
                        testId="session-mcp-created-id"
                      />
                    )}
                    <CopyValue
                      label={
                        created.tokenEndpointAuthMethod === 'api_key'
                          ? t('sessionMcp.ui.apiKey', 'API key')
                          : t('sessionMcp.ui.clientSecret', 'Client secret')
                      }
                      value={created.clientSecret!}
                      testId="session-mcp-created-secret"
                    />
                  </>
                )}
              </SettingsCard>
            )}

            <section className="flex flex-col gap-3" data-testid="session-mcp-clients">
              <h3 className="text-lg font-semibold text-po-hi">{t('sessionMcp.ui.clients', 'Clients')}</h3>
              {remoteCaller ? (
                <SettingsNote data-testid="session-mcp-remote-note">
                  {t(
                    'sessionMcp.ui.newClientsCanOnlyBeCreatedOnThe',
                    'New clients can only be created on the machine Po runs on. From here you can still revoke them.',
                  )}{' '}
                </SettingsNote>
              ) : null}
              <SettingsCard>
                {count === 0 ? (
                  <SettingsRow>
                    <SettingsRowText>
                      <SettingsRowTitle>{t('sessionMcp.ui.noClientsYet', 'No clients yet')}</SettingsRowTitle>
                      <SettingsRowDescription>
                        {t(
                          'sessionMcp.ui.clientsYouConnectToThisSessionAreListed',
                          'Clients you connect to this session are listed here.',
                        )}
                      </SettingsRowDescription>
                    </SettingsRowText>
                  </SettingsRow>
                ) : (
                  clients.map((client) => (
                    <SettingsRow key={client.clientId}>
                      <SettingsRowText>
                        <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                          {client.name}
                          <Badge tone="neutral">
                            {AUTH_METHOD_LABEL(t)[client.tokenEndpointAuthMethod] ?? client.tokenEndpointAuthMethod}
                          </Badge>
                          <Badge tone="neutral">
                            {client.routing === 'single_session'
                              ? t('sessionMcp.ui.routingSingleSession', 'Single session')
                              : t('sessionMcp.ui.routingConversation', 'Per conversation')}
                          </Badge>
                          {client.toolPrefix ? (
                            <Badge tone="neutral" className="font-mono">
                              {client.toolPrefix}_*
                            </Badge>
                          ) : null}
                          {client.serverId ? (
                            <Badge tone="neutral" className="font-mono">
                              {t('sessionMcp.ui.serverTag', 'Server {value1}', { value1: client.serverId.slice(0, 8) })}
                            </Badge>
                          ) : null}
                        </SettingsRowTitle>
                        {confirmRevokeClient?.clientId === client.clientId ? (
                          <div
                            data-testid={`session-mcp-revoke-confirm-${client.clientId}`}
                            className="mt-2 flex flex-wrap items-center gap-2 text-xs"
                          >
                            <span className="text-po-dim">
                              {t('sessionMcp.ui.revokeClientConfirmPrompt', 'Revoke {value1}?', {
                                value1: client.name,
                              })}
                            </span>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={revokingClientId === client.clientId}
                              onClick={() => setConfirmRevokeClient(undefined)}
                            >
                              {t('sessionMcp.ui.cancel', 'Cancel')}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="danger-outline"
                              data-testid={`session-mcp-revoke-confirm-btn-${client.clientId}`}
                              loading={revokingClientId === client.clientId}
                              onClick={() => void revoke(client.clientId)}
                            >
                              {t('sessionMcp.ui.revoke_0be72', 'Revoke')}
                            </Button>
                          </div>
                        ) : null}
                      </SettingsRowText>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={revokingClientId === client.clientId}
                            aria-label={t('sessionMcp.ui.actionsFor', 'Actions for {value1}', { value1: client.name })}
                            data-testid={`session-mcp-client-menu-${client.clientId}`}
                          >
                            <KebabIcon aria-hidden className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmRevokeClient(client)}>
                            {t('sessionMcp.ui.revoke_0be72', 'Revoke')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </SettingsRow>
                  ))
                )}
              </SettingsCard>
            </section>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
