import { currentLocale, useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@agimon-ai/po-web-components';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { mcpSession } from '../../../../../../../generated/client';
import { providerAccount } from '../../../../../../types/mcpSignIn';
import { mcpSessionServerActionsSlot } from '../../../../../../types/serverActions';
import {
  type McpSessionAuthStatusItem,
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
  parseMcpSessionApprovalStatus,
} from '../../../../../../types/webMcp';
import {
  requestMcpSessionAuthorization,
  requestMcpSessionAutoApprove,
  requestMcpSessionDisconnect,
} from '../_lib/mcpSessionCommands';
import { supplySessionSecret } from '../_lib/mcpSessionSecretApi';
import { sessionLabel, useMcpInventory } from '../_lib/useMcpInventory';
import { removalDescription, useMcpSignIn } from '../_lib/useMcpSignIn';
import { McpSecretPrompt } from './McpSecretPrompt';
import { McpSessionApprovalRow } from './McpSessionApprovalRow';
import { McpToolDetailDialog, type McpToolTarget } from './McpToolDetailDialog';

/** One secret ask's progress, keyed by session, server and name so a reply never lands on another row. */
type SecretAsk = { pending: boolean; error?: string };

function secretKey(sessionId: string, server: string, name: string): string {
  return `${sessionId}\u0000${server}\u0000${name}`;
}

function tokenEstimate(value: number | null): string {
  return value === null ? '-' : `~${value.toLocaleString(currentLocale())}`;
}

export function SessionInventoryView({
  title,
  label,
  children,
  permissions,
  permissionTitle,
}: {
  title: string;
  label?: string;
  children: React.ReactNode;
  permissions?: React.ReactNode;
  permissionTitle: string;
}) {
  return (
    <section data-testid="context-mcp-auth" className="flex min-w-0 flex-col gap-3 bg-po-bg p-3 text-sm text-po-hi">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">{title}</h3>
        {label ? (
          <span className="break-words rounded border border-po-border px-2 py-1 text-sm text-po-dim">{label}</span>
        ) : null}
      </div>
      {children}
      {permissions ? (
        <details>
          <summary>{permissionTitle}</summary>
          {permissions}
        </details>
      ) : null}
    </section>
  );
}

export function SessionServerCard({ children }: { children: React.ReactNode }) {
  return <li className="flex min-w-0 flex-col gap-1 rounded-lg border border-po-border p-3">{children}</li>;
}

function ServerActions({
  inventory,
  props,
  item,
  waitsForSecret,
  remove,
}: {
  inventory: ReturnType<typeof useMcpInventory>;
  props: WebPluginSlotProps;
  item: McpSessionAuthStatusItem;
  waitsForSecret: boolean;
  remove: (trigger: HTMLButtonElement | null) => void;
}) {
  const { sessionId, sendSessionFrame, slotData } = props;
  const t = useT();
  const serverActions = slotData?.(mcpSessionServerActionsSlot) ?? [];
  const { name, state, authorizationUrl } = item;
  const eligible =
    !waitsForSecret &&
    state !== 'disabled' &&
    Boolean(item.oauthEligible || state === 'needs-auth' || authorizationUrl);
  const account = useMcpSignIn(
    mcpSession,
    sessionId,
    eligible ? name : undefined,
    JSON.stringify([state, inventory.revision, inventory.data?.environmentId]),
    t,
    inventory.data,
  );
  const { preview } = account;
  const environmentId = preview?.environmentId;
  const environment =
    sessionLabel(environmentId, inventory.data?.environmentLabel) ?? t('mcp.account.current', 'Current environment');
  const inherited = preview?.grant && preview.grant.environmentId !== environmentId;
  const trigger = useRef<HTMLButtonElement>(null);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [popupBlocked, setPopupBlocked] = useState(false);
  // Only retain a tab while it is our blank placeholder. Never close the provider's page.
  const pendingTab = useRef<Window | null>(null);
  const [attempt, setAttempt] = useState<{ initial: string; environment?: string; progressed?: boolean } | null>(null);
  const pending = Boolean(attempt || authorizationUrl);
  const ready = account.canLogin && (!attempt || attempt.environment === environmentId);
  const busy = pending || state === 'connecting';
  const closePendingTab = () => {
    pendingTab.current?.close();
    pendingTab.current = null;
  };
  useEffect(() => () => closePendingTab(), []);
  const reloadAccount = useEffectEvent(() => account.reload());
  // A rejected command may never publish a new state. Release the placeholder without replaying the request.
  useEffect(() => {
    if (!attempt || attempt.progressed) return;
    const timeout = window.setTimeout(() => {
      closePendingTab();
      setAttempt(null);
      reloadAccount();
    }, 30_000);
    return () => window.clearTimeout(timeout);
  }, [attempt]);
  if (attempt) {
    if (
      !eligible ||
      (preview && environmentId !== attempt.environment) ||
      // Reauthorization disconnects the old transport before starting OAuth.
      (attempt.progressed && state === 'closed') ||
      ((attempt.progressed || state !== attempt.initial) && (state === 'connected' || state === 'failed'))
    ) {
      setAttempt(null);
      setCopyFeedback('');
      setPopupBlocked(false);
    } else if (
      !attempt.progressed &&
      (authorizationUrl || state === 'connecting' || (state === 'needs-auth' && attempt.initial !== state))
    )
      setAttempt({ ...attempt, progressed: true });
  }
  useEffect(() => {
    if (!attempt) {
      closePendingTab();
      return;
    }
    const tab = pendingTab.current;
    if (ready && authorizationUrl && tab && !tab.closed) {
      tab.location.replace(authorizationUrl);
      pendingTab.current = null;
    }
  }, [attempt, ready, authorizationUrl]);
  const isLoopbackBrowser =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1' ||
      window.location.hostname === '[::1]' ||
      window.location.hostname === '::1');
  const isRemoteLoopback = (mode?: string) => mode === 'loopback' && !isLoopbackBrowser;
  const authorize = () => {
    if (!sessionId || !ready || !eligible || busy) return;
    setAttempt({ initial: state, environment: environmentId });
    setCopyFeedback('');
    if (isRemoteLoopback(item.callbackMode)) {
      setPopupBlocked(false);
    } else {
      // Reserve the tab during the click. Opening it after asynchronous discovery is blocked by browsers.
      const tab = window.open('about:blank', '_blank');
      setPopupBlocked(tab === null);
      if (tab) {
        tab.opener = null;
        tab.document.title = t('mcp.ui.mcpAuthorization', 'MCP authorization');
        tab.document.body.textContent = t(
          'mcp.ui.preparingAuthorizationReturnToPoForProgressOrManual',
          'Preparing authorization. Return to Po for progress or manual sign-in.',
        );
        pendingTab.current = tab;
      }
    }
    requestMcpSessionAuthorization(sendSessionFrame, sessionId, name);
  };
  const copyLink = async () => {
    if (!authorizationUrl) return;
    try {
      await navigator.clipboard.writeText(authorizationUrl);
      setCopyFeedback(t('mcp.ui.linkCopied', 'Link copied.'));
    } catch {
      setCopyFeedback(
        t(
          'mcp.ui.clipboardUnavailableSelectTheLinkAboveAndCopyIt',
          'Clipboard unavailable. Select the link above and copy it manually.',
        ),
      );
    }
  };
  const loginLabel = environment
    ? t('mcp.account.signIn', 'Sign in for {environment}', { environment })
    : t('mcp.ui.signInLabel', 'Sign in');
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 break-words text-base font-semibold text-po-hi">{item.name}</span>
        {eligible && !busy && state !== 'connected' && !preview?.grant && !item.oauthAuthorized ? (
          <Button
            variant="subtle"
            size="xs"
            aria-label={t('mcp.ui.authorizeServer', 'Authorize {name}', { name })}
            disabled={!sessionId || !ready}
            onClick={authorize}
          >
            {t('mcp.ui.signInLabel', 'Sign in')}
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('mcp.ui.actionsFor', 'Actions for {name}', { name: item.name })}
              disabled={sessionId === null || item.state === 'disabled'}
              ref={trigger}
            >
              <KebabIcon aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {environmentId ? (
              <DropdownMenuItem disabled>
                {name} · {environment}
              </DropdownMenuItem>
            ) : null}
            {eligible ? (
              <DropdownMenuItem disabled={!ready || busy} onSelect={authorize}>
                {preview?.grant && !inherited
                  ? t('mcp.account.switch', 'Switch account for {environment}', { environment })
                  : loginLabel}
              </DropdownMenuItem>
            ) : null}
            {state !== 'disabled' && state !== 'closed' && !waitsForSecret && !busy ? (
              <DropdownMenuItem
                onSelect={() => {
                  if (sessionId) sendSessionFrame(sessionId, { type: 'prompt', message: '/mcp connect ' + name });
                }}
              >
                {t('mcp.ui.refreshTools', 'Refresh tools')}
              </DropdownMenuItem>
            ) : null}
            {environmentId && props.openSettings ? (
              <DropdownMenuItem onSelect={() => props.openSettings?.('vault', { environmentId })}>
                {t('mcp.account.manageEnvironments', 'Manage environments…')}
              </DropdownMenuItem>
            ) : null}
            {eligible && environment && account.canRemove && !busy ? (
              <DropdownMenuItem onSelect={() => remove(trigger.current)}>
                {t('mcp.account.removeFor', 'Remove {environment} sign-in…', { environment })}
              </DropdownMenuItem>
            ) : null}
            {item.state === 'connected' || waitsForSecret ? (
              <DropdownMenuItem
                onSelect={() => {
                  if (sessionId !== null) requestMcpSessionDisconnect(sendSessionFrame, sessionId, item.name);
                }}
              >
                {t('mcp.ui.disconnectSession', 'Disconnect this session')}
              </DropdownMenuItem>
            ) : null}
            {serverActions.map((fill) => (
              <DropdownMenuItem key={fill.data.id} onSelect={() => fill.data.run(item.name, props)}>
                {fill.data.label}
              </DropdownMenuItem>
            ))}
            {!(item.oauthEligible || item.state === 'needs-auth' || item.authorizationUrl) &&
            item.state !== 'connected' &&
            !waitsForSecret &&
            serverActions.length === 0 ? (
              <DropdownMenuItem disabled>
                {t('mcp.ui.authorizationUnavailable', 'Authorization unavailable')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {preview?.grant && !preview.uncertainty ? (
        <>
          <p>
            {inherited
              ? t('mcp.account.inheritedDefault', 'Inherited from Default')
              : t('mcp.account.savedHere', 'Sign-in saved for {environment}', { environment })}
          </p>
          {account.verified ? <p className="break-words">{providerAccount(preview.grant, t)}</p> : null}
        </>
      ) : null}
      <p className={waitsForSecret ? 'text-po-magenta' : 'text-po-dim'}>
        {waitsForSecret
          ? t('mcp.ui.needsSecretStatus', 'needs secret')
          : {
              connected: t('mcp.state.connectedTitle', 'Connected'),
              connecting: t('mcp.state.connecting', 'connecting'),
              degraded: t('mcp.state.degraded', 'degraded'),
              'needs-auth': t('mcp.state.needsAuth', 'needs auth'),
              'not-connected': t('mcp.state.notConnected', 'not connected'),
              closed: t('mcp.state.closed', 'closed'),
              failed: t('mcp.state.failed', 'failed'),
              disabled: t('mcp.state.disabled', 'disabled'),
            }[state]}
        {item.tools?.length
          ? ' · ' +
            item.tools.length +
            ' ' +
            (item.tools.length === 1 ? t('mcp.ui.tool', 'tool') : t('mcp.ui.toolsLabel', 'tools'))
          : null}
      </p>
      {eligible && sessionId && !account.canLogin ? (
        <div className="text-sm text-po-dim">
          <output>{account.summary}</output>{' '}
          {!account.loading ? (
            <Button size="xs" variant="ghost" onClick={account.reload}>
              {t('mcp.account.checkAgain', 'Check again')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {eligible && state === 'failed' && !pending ? (
        <output className="text-sm text-po-red">
          {t('mcp.account.verifyFailed', 'Could not verify this connection.')}
        </output>
      ) : null}
      {pending && eligible ? (
        <div className="flex flex-col gap-2 pl-3 text-sm text-po-dim">
          <output>
            {popupBlocked
              ? t('mcp.account.popup', 'New tab blocked. Open the link when ready.')
              : authorizationUrl
                ? t('mcp.ui.waitingForYouToCompleteAuthorization', 'Waiting for you to complete authorization.')
                : state === 'connecting'
                  ? t('mcp.account.checkingConnection', 'Checking connection…')
                  : t('mcp.account.preparing', 'Preparing sign-in…')}
          </output>
          {/* A session-started OAuth flow already has a validated URL even without a saved-account preview. */}
          {sessionId &&
          authorizationUrl &&
          (ready || (!attempt && state === 'needs-auth' && !preview?.uncertainty && !account.removing)) ? (
            <div className="flex flex-col gap-2">
              {isRemoteLoopback(item.callbackMode) ? (
                <output className="text-sm text-po-dim">
                  {t(
                    'mcp.ui.loopbackOnlyRemoteHint',
                    'Sign-in for this server only finishes in a browser on this host. Copy the link and open it there.',
                  )}
                </output>
              ) : null}
              {copyFeedback ? (
                <Input
                  aria-label={t('mcp.ui.oauthAuthorizationUrl', 'OAuth authorization URL')}
                  readOnly
                  value={authorizationUrl}
                  onFocus={(event) => event.currentTarget.select()}
                />
              ) : null}
              {isRemoteLoopback(item.callbackMode) ? null : (
                <a
                  href={authorizationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-base font-medium text-po-blue underline underline-offset-2"
                >
                  {t('mcp.ui.openAuthorizationPage', 'open authorization page')}
                </a>
              )}
              <Button variant="outline" size="xs" onClick={() => void copyLink()}>
                {t('mcp.ui.copyLinkAction', 'copy link')}
              </Button>
            </div>
          ) : null}
          {copyFeedback ? <output className="text-sm text-po-dim">{copyFeedback}</output> : null}
          {sessionId ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                closePendingTab();
                setAttempt(null);
                setCopyFeedback('');
                setPopupBlocked(false);
                requestMcpSessionDisconnect(sendSessionFrame, sessionId, name);
              }}
            >
              {t('mcp.ui.cancel', 'Cancel')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** Keep configured servers actionable even before they have discovered any tools. */
export function McpSessionAuthSection(props: WebPluginSlotProps) {
  const { sessionId, statuses, sendSessionFrame, contextInventory = [] } = props;
  const t = useT();
  const inventory = useMcpInventory(sessionId, statuses[MCP_SESSION_AUTH_STATUS_KEY]);
  const { servers } = inventory;
  const label = sessionLabel(inventory.data?.environmentId, inventory.data?.environmentLabel);
  const approval = parseMcpSessionApprovalStatus(statuses[MCP_SESSION_APPROVAL_STATUS_KEY]);
  const [accountRevision, bumpAccounts] = useState<Record<string, number>>({});
  const [unauthorizeTarget, setUnauthorizeTarget] = useState<{ sessionId: string; name: string } | null>(null);
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  const [toolTarget, setToolTarget] = useState<McpToolTarget | null>(null);
  const [secretAsks, setSecretAsks] = useState<Record<string, SecretAsk>>({});
  const unauthorizeServer =
    unauthorizeTarget?.sessionId === sessionId
      ? servers.find((item) => item.name === unauthorizeTarget.name)
      : undefined;

  const account = useMcpSignIn(
    mcpSession,
    sessionId,
    unauthorizeServer?.name,
    unauthorizeServer?.state,
    t,
    inventory.data,
  );
  const override =
    account.preview?.fallback &&
    account.preview.grant?.environmentId === account.preview.environmentId &&
    !account.preview.uncertainty
      ? account.preview
      : undefined;
  const supplySecret = async (server: string, name: string, value: string): Promise<boolean> => {
    if (sessionId === null) return false;
    const key = secretKey(sessionId, server, name);
    setSecretAsks((current) => ({ ...current, [key]: { pending: true } }));
    const result = await supplySessionSecret(sessionId, { server, name, value });
    // On success the status line drops the name and the row goes with it.
    setSecretAsks((current) => ({
      ...current,
      [key]: result.ok ? { pending: false } : { pending: false, error: result.error },
    }));
    return result.ok;
  };

  return (
    <>
      <SessionInventoryView
        title={t('mcp.ui.serversTitle', 'MCP servers')}
        label={label}
        permissionTitle={t('mcp.ui.permissions', 'MCP permissions')}
        permissions={
          servers.length && approval ? (
            <McpSessionApprovalRow
              status={approval}
              disabled={!sessionId}
              onCheckedChange={(enabled) => {
                if (sessionId) requestMcpSessionAutoApprove(sendSessionFrame, sessionId, enabled);
              }}
            />
          ) : undefined
        }
      >
        {inventory.failed ? (
          <div role="alert">
            {t('mcp.ui.inventoryFailed', 'Could not refresh MCP servers.')}{' '}
            <Button size="sm" variant="outline" onClick={inventory.retry}>
              {t('mcp.ui.retry', 'Retry')}
            </Button>
          </div>
        ) : !servers.length ? (
          <p>
            {inventory.loading
              ? t('mcp.ui.loadingServers', 'Loading servers…')
              : inventory.data?.enabled === false
                ? t('mcp.ui.disabledForSession', 'MCP is disabled for this session.')
                : t('mcp.ui.empty', 'No MCP servers configured.')}
          </p>
        ) : null}
        <ul
          aria-label={t('mcp.ui.externalServersTitle', 'External MCP servers Po uses')}
          className="flex flex-col gap-2"
        >
          {servers.map((item) => {
            // Only the context inventory measures what is actually emitted to the model.
            const tools = contextInventory.filter(
              (inventoryItem) => inventoryItem.source === 'mcp' && inventoryItem.owner === item.name,
            );
            const reachable = (item.tools ?? []).filter(
              (candidate) => !tools.some((tool) => tool.name === candidate.piName),
            );
            const missingSecrets = item.missingSecrets ?? [];
            const waitsForSecret = missingSecrets.length > 0 && item.state !== 'connected';
            return (
              <SessionServerCard key={item.name}>
                <ServerActions
                  inventory={inventory}
                  key={JSON.stringify([sessionId, item.name, accountRevision[item.name]])}
                  props={props}
                  item={item}
                  waitsForSecret={waitsForSecret}
                  remove={(trigger) => {
                    if (sessionId) {
                      actionTrigger.current = trigger;
                      setUnauthorizeTarget({ sessionId, name: item.name });
                    }
                  }}
                />
                {(waitsForSecret ? missingSecrets : []).map((name) => {
                  const ask = sessionId === null ? undefined : secretAsks[secretKey(sessionId, item.name, name)];
                  return (
                    <McpSecretPrompt
                      key={name}
                      server={item.name}
                      name={name}
                      disabled={sessionId === null}
                      pending={ask?.pending ?? false}
                      {...(ask?.error ? { error: ask.error } : {})}
                      onSubmit={(value) => supplySecret(item.name, name, value)}
                    />
                  );
                })}
                {tools.length > 0 ? (
                  <ul
                    aria-label={t('mcp.ui.toolsAndSkills', '{name} tools and skills', { name: item.name })}
                    className="flex flex-col"
                  >
                    {tools.map((tool) => {
                      const identity = item.tools?.find((candidate) => candidate.piName === tool.name);
                      return (
                        <li
                          key={`${tool.itemKind}:${tool.name}`}
                          data-active={tool.active}
                          className="flex min-w-0 items-center gap-2 py-px pl-3"
                        >
                          <abbr
                            title={tool.itemKind === 'skill' ? t('mcp.ui.skill', 'skill') : t('mcp.ui.tool', 'tool')}
                            className={`w-3 shrink-0 text-2xs font-semibold no-underline ${tool.active ? 'text-po-violet' : 'text-po-dim'}`}
                          >
                            {tool.itemKind === 'skill' ? t('mcp.ui.skillBadge', 'S') : t('mcp.ui.toolBadge', 'T')}
                          </abbr>
                          {tool.itemKind === 'tool' ? (
                            <Button
                              variant="ghost"
                              size="card"
                              aria-label={t('mcp.ui.openSchemaFor', 'Open schema for {name}', { name: tool.name })}
                              data-testid={`context-mcp-tool-${tool.name}`}
                              disabled={sessionId === null || identity === undefined}
                              onClick={() => {
                                if (sessionId !== null && identity !== undefined)
                                  setToolTarget({
                                    sessionId,
                                    server: item.name,
                                    tool: identity.name,
                                    piName: identity.piName,
                                    inContext: tool.active,
                                  });
                              }}
                              className={`min-w-0 flex-1 truncate rounded-none py-0 text-left text-base ${tool.active ? 'text-po-hi' : 'text-po-dim'}`}
                            >
                              {tool.name}
                            </Button>
                          ) : (
                            <span className="min-w-0 flex-1 truncate text-base text-po-dim">{tool.name}</span>
                          )}
                          <span
                            className={`w-14 shrink-0 text-right text-sm ${tool.active ? 'text-po-text' : 'text-po-dim'}`}
                          >
                            {tool.active ? tokenEstimate(tool.tokens) : `(${tokenEstimate(tool.tokens)})`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {reachable.length > 0 ? (
                  <div className="flex flex-col">
                    <p className="pl-3 text-sm text-po-dim">
                      {t('mcp.ui.availableNotInContext', '{length} available {value2}, not in context', {
                        length: reachable.length,
                        value2: reachable.length === 1 ? t('mcp.ui.tool', 'tool') : t('mcp.ui.toolsLabel', 'tools'),
                      })}
                    </p>
                    <ul
                      aria-label={t('mcp.ui.reachableTools', '{name} reachable tools', { name: item.name })}
                      className="flex flex-col"
                    >
                      {reachable.map((tool) => (
                        <li key={tool.name} className="flex min-w-0">
                          <Button
                            variant="ghost"
                            size="card"
                            data-testid={`context-mcp-reachable-${item.name}-${tool.name}`}
                            title={t(
                              'mcp.ui.openTheToolSDescriptionAndSchema',
                              "open the tool's description and schema",
                            )}
                            disabled={sessionId === null}
                            onClick={() => {
                              if (sessionId !== null)
                                setToolTarget({
                                  sessionId,
                                  server: item.name,
                                  tool: tool.name,
                                  piName: tool.piName,
                                  inContext: false,
                                });
                            }}
                            className="min-w-0 flex-1 flex-row items-center gap-2 rounded-none py-px pr-0 pl-3"
                          >
                            <abbr
                              title={t('mcp.ui.tool', 'tool')}
                              className="w-3 shrink-0 text-2xs font-semibold text-po-violet no-underline"
                            >
                              {t('mcp.ui.toolBadge', 'T')}
                            </abbr>
                            <span className="min-w-0 flex-1 truncate text-left text-base text-po-text">
                              {tool.piName ?? tool.name}
                            </span>
                            <span
                              title={t(
                                'mcp.ui.whatTheSchemaWouldCostIfAddedToContext',
                                'what the schema would cost if added to context directly',
                              )}
                              className="w-14 shrink-0 text-right text-sm text-po-dim"
                            >
                              {tool.tokens === undefined ? '(-)' : `(~${tool.tokens.toLocaleString(currentLocale())})`}
                            </span>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : waitsForSecret || tools.length > 0 ? null : (
                  <p className="pl-3 text-sm text-po-dim">
                    {t('mcp.ui.noToolsOrSkillsReported', 'no tools or skills reported')}
                  </p>
                )}
              </SessionServerCard>
            );
          })}
        </ul>
      </SessionInventoryView>
      <McpToolDetailDialog target={toolTarget} onClose={() => setToolTarget(null)} />
      <Dialog
        open={unauthorizeServer !== undefined}
        onOpenChange={(open) => {
          if (!open) setUnauthorizeTarget(null);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            actionTrigger.current?.focus();
          }}
        >
          <DialogHeader dismissible>
            <div className="flex min-w-0 flex-col gap-2">
              <DialogTitle>
                {override
                  ? t('mcp.account.useSource', 'Use {source} instead?', { source: 'Default' })
                  : t('mcp.account.remove', 'Remove saved sign-in')}{' '}
                · {unauthorizeTarget?.name}
              </DialogTitle>
              <DialogDescription>
                {account.summary ?? t('mcp.account.unavailable', 'Sign-in details unavailable.')}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            <p className="break-words text-base leading-relaxed text-po-dim">
              {account.preview && !account.preview.uncertainty ? removalDescription(account.preview, t, label) : null}
            </p>
          </DialogBody>
          <DialogFooter className="flex-wrap border-t border-po-border-soft px-4 py-3">
            <Button variant="ghost" onClick={() => setUnauthorizeTarget(null)} disabled={account.removing}>
              {override
                ? t('mcp.account.keep', 'Keep {environment}', {
                    environment: label ?? t('mcp.account.current', 'Current environment'),
                  })
                : t('mcp.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="outline" onClick={account.reload} disabled={account.removing}>
              {t('mcp.ui.checkStatus', 'Check status')}
            </Button>
            <Button
              variant="danger"
              disabled={!account.canRemove || !unauthorizeServer}
              onClick={async () => {
                if (await account.remove()) {
                  if (unauthorizeTarget)
                    bumpAccounts((value) => ({
                      ...value,
                      [unauthorizeTarget.name]: (value[unauthorizeTarget.name] ?? 0) + 1,
                    }));
                  setUnauthorizeTarget((current) => (current === unauthorizeTarget ? null : current));
                }
              }}
            >
              {override
                ? t('mcp.account.removeOverride', 'Remove override')
                : t('mcp.account.remove', 'Remove saved sign-in')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
