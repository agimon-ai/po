import { useLocale, useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  Input,
  LoadingState,
  SectionLabel,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { SessionMcpCallStatus } from '../../../types/sessionMcp';
import { sessionMcpToolsPrompt } from '../_lib/sessionMcpPrompt';
import { useSessionMcp, type SessionMcpViewState } from '../_lib/useSessionMcp';

const TONES = {
  running: 'running',
  succeeded: 'ok',
  failed: 'error',
  cancelled: 'neutral',
  interrupted: 'neutral',
} as const;

function CallStatus({ status }: { status: SessionMcpCallStatus }) {
  const t = useT();
  const labels = {
    running: t('sessionMcp.ui.running', 'running'),
    succeeded: t('sessionMcp.ui.succeeded', 'succeeded'),
    failed: t('sessionMcp.ui.failed', 'failed'),
    cancelled: t('sessionMcp.ui.cancelled', 'cancelled'),
    interrupted: t('sessionMcp.ui.interrupted', 'interrupted'),
  };
  return (
    <StatusBadge tone={TONES[status]} size="xs">
      {labels[status]}
    </StatusBadge>
  );
}

function McpError({ state }: { state: SessionMcpViewState }) {
  const t = useT();
  return state.error === undefined ? null : (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 border-b border-po-border px-4 py-3 text-sm text-po-red"
    >
      <span>
        {state.error} {t('sessionMcp.ui.displayedDataMayBeOutOfDate', 'Displayed data may be out of date.')}
      </span>
      <Button variant="outline" size="xs" onClick={state.refresh}>
        {t('sessionMcp.ui.retry', 'retry')}
      </Button>
    </div>
  );
}

/** Remote calls are not chat messages and never enter the agent's transcript. */
export function SessionMcp({ state }: { state: SessionMcpViewState }) {
  const locale = useLocale();
  const t = useT();
  const calls = state.snapshot?.calls ?? [];
  return (
    <section
      data-testid="session-mcp-history"
      aria-label={t('sessionMcp.ui.mcpCallHistory', 'MCP call history')}
      className="flex h-full min-h-0 flex-col bg-po-bg text-po-text"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border px-5 py-4">
        <div>
          <h2 className="text-lg font-semibold text-po-hi">
            {t('sessionMcp.ui.remoteMCPActivity', 'Remote MCP activity')}
          </h2>
          <p className="mt-1 text-sm text-po-dim">
            {t('sessionMcp.ui.callsRecorded', '{count} calls recorded', { count: state.snapshot?.total ?? 0 })} ·{' '}
            {state.before === undefined
              ? t('sessionMcp.ui.latestCalls', 'latest calls')
              : t('sessionMcp.ui.olderCalls', 'older calls')}
          </p>
        </div>
        {state.before === undefined ? (
          <StatusBadge tone={state.error ? 'error' : 'info'} size="sm">
            {state.error ? t('sessionMcp.ui.offline', 'offline') : t('sessionMcp.ui.live', 'live')}
          </StatusBadge>
        ) : (
          <Button variant="outline" size="sm" onClick={state.showLatest}>
            {t('sessionMcp.ui.latestCalls', 'latest calls')}
          </Button>
        )}
      </div>
      <McpError state={state} />
      <div className="min-h-0 flex-1 overflow-y-auto px-5" aria-busy={state.loading}>
        {state.loading ? (
          <LoadingState label={t('sessionMcp.ui.loadingMCPCalls', 'Loading MCP calls...')} className="py-8" />
        ) : calls.length === 0 ? (
          <EmptyState
            title={t('sessionMcp.ui.noMCPCallsRecordedYet', 'no MCP calls recorded yet')}
            description={t(
              'sessionMcp.ui.remoteToolCallsWillAppearHereAsThey',
              'Remote tool calls will appear here as they start. Calls made before history capture was added are not available.',
            )}
            className="py-8"
          />
        ) : (
          <Accordion type="multiple">
            {calls.map((call) => (
              <AccordionItem key={call.id} value={call.id}>
                <AccordionTrigger className="py-3" data-testid={`mcp-call-${call.id}`}>
                  <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                    <CallStatus status={call.status} />
                    <span className="min-w-0 break-all text-base font-semibold text-po-hi">{call.toolName}</span>
                    <span className="ml-auto flex shrink-0 items-center gap-3 text-sm text-po-dim">
                      <span>
                        {call.finishedAt === undefined
                          ? t('sessionMcp.ui.inProgress', 'in progress')
                          : t('sessionMcp.ui.ms', '{value1} ms', {
                              value1: Math.max(0, call.finishedAt - call.startedAt).toLocaleString(locale),
                            })}
                      </span>
                      <time
                        dateTime={new Date(call.startedAt).toISOString()}
                        title={new Date(call.startedAt).toLocaleString(locale)}
                      >
                        {new Date(call.startedAt).toLocaleTimeString(locale)}
                      </time>
                    </span>
                  </span>
                </AccordionTrigger>
                <AccordionContent className="space-y-3 pb-4">
                  <p className="text-sm text-po-dim">
                    {call.clientName} · {new Date(call.startedAt).toLocaleString(locale)}
                  </p>
                  <SectionLabel>{t('sessionMcp.ui.arguments', 'arguments')}</SectionLabel>
                  <div className="max-h-64 overflow-auto">
                    <CodeBlock text={call.input} className="language-json" />
                  </div>
                  <SectionLabel>{t('sessionMcp.ui.result', 'result')}</SectionLabel>
                  {call.output === undefined ? (
                    <p className="text-sm text-po-dim">
                      {call.status === 'interrupted'
                        ? t(
                            'sessionMcp.ui.theHostStoppedBeforeAResultWasRecorded',
                            'The host stopped before a result was recorded.',
                          )
                        : t('sessionMcp.ui.waitingForTheToolResult', 'Waiting for the tool result.')}
                    </p>
                  ) : (
                    <div className="max-h-80 overflow-auto">
                      <CodeBlock text={call.output} className="language-json" />
                    </div>
                  )}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-po-border px-5 py-3">
        <p className="text-sm text-po-dim">
          {t(
            'sessionMcp.ui.textPreviewsAreLimitedTo16KBCommon',
            'Text previews are limited to 16 KB. Common credential fields are redacted.',
          )}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={state.loading || state.snapshot?.nextBefore === undefined}
          onClick={state.loadOlder}
        >
          {t('sessionMcp.ui.olderCalls', 'older calls')}
        </Button>
      </div>
    </section>
  );
}

type CopyState = 'idle' | 'copied' | 'failed';

/** Inventory comes from the same grant-filtered surface that the remote caller can use. */
export function SessionMcpTools({ state }: { state: SessionMcpViewState }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [selectedClientId, setSelectedClientId] = useState<string>('catalog');
  const [revokedNotice, setRevokedNotice] = useState(false);

  const isDirectSession = state.snapshot?.mode === 'direct_session';
  const connections = state.snapshot?.connections ?? [];
  const selectedConnection =
    isDirectSession && selectedClientId !== 'catalog'
      ? connections.find((conn) => conn.clientId === selectedClientId)
      : undefined;

  useEffect(() => {
    if (!isDirectSession || selectedClientId === 'catalog') {
      setRevokedNotice(false);
      return;
    }
    const exists = connections.some((conn) => conn.clientId === selectedClientId);
    if (!exists) {
      setSelectedClientId('catalog');
      setRevokedNotice(true);
    }
  }, [isDirectSession, selectedClientId, connections]);

  const tools = selectedConnection
    ? selectedConnection.tools
    : (state.snapshot?.exportCatalog?.tools ?? state.snapshot?.tools ?? []);
  const skills = selectedConnection
    ? selectedConnection.skills
    : (state.snapshot?.exportCatalog?.skills ?? state.snapshot?.skills ?? []);
  const toolPrefix = selectedConnection ? selectedConnection.toolPrefix : state.snapshot?.toolPrefix;

  async function copyPrompt(): Promise<void> {
    if (navigator.clipboard === undefined) {
      setCopyState('failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(sessionMcpToolsPrompt(tools, toolPrefix));
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  const needle = query.trim().toLowerCase();
  const filtered = tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(needle));
  const filteredSkills = skills.filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(needle));
  return (
    <section
      data-testid="session-mcp-tools"
      aria-label={t('sessionMcp.ui.availableMCPTools', 'Available MCP tools')}
      className="flex min-h-0 flex-1 flex-col text-po-text"
    >
      <div className="space-y-3 border-b border-po-border-soft px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <SectionLabel>
            {selectedConnection
              ? t('sessionMcp.ui.effectiveGrant', 'Effective grant: {value1}', { value1: selectedConnection.name })
              : isDirectSession
                ? t('sessionMcp.ui.sessionExportCatalog', 'Session export catalog')
                : t('sessionMcp.ui.availableTools', 'available tools')}
          </SectionLabel>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="session-mcp-copy-prompt"
              disabled={!state.snapshot?.available || tools.length === 0}
              onClick={() => void copyPrompt()}
            >
              {copyState === 'copied'
                ? t('sessionMcp.ui.copied', 'copied')
                : t('sessionMcp.ui.copyAsPrompt', 'copy as prompt')}
            </Button>
            <StatusBadge tone="info" size="xs">
              {tools.length}
            </StatusBadge>
          </div>
        </div>
        {isDirectSession && connections.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" data-testid="session-mcp-connection-selector">
            <Button
              type="button"
              size="xs"
              variant={selectedClientId === 'catalog' ? 'primary' : 'outline'}
              onClick={() => {
                setSelectedClientId('catalog');
                setRevokedNotice(false);
              }}
            >
              {t('sessionMcp.ui.exportCatalogTab', 'Export catalog')}
            </Button>
            {connections.map((conn) => (
              <Button
                key={conn.clientId}
                type="button"
                size="xs"
                variant={selectedClientId === conn.clientId ? 'primary' : 'outline'}
                onClick={() => {
                  setSelectedClientId(conn.clientId);
                  setRevokedNotice(false);
                }}
              >
                {conn.name}
              </Button>
            ))}
          </div>
        ) : null}
        {revokedNotice ? (
          <p role="status" className="text-xs text-po-dim" data-testid="session-mcp-connection-revoked">
            {t('sessionMcp.ui.connectionRevoked', 'Connection revoked. Showing the unprefixed session export catalog.')}
          </p>
        ) : null}
        <div className="text-sm text-po-dim">
          <p>
            {state.snapshot?.boundClient
              ? t('sessionMcp.ui.boundClientGrant', 'Granted to {value1} for this conversation.', {
                  value1: state.snapshot.boundClient.name,
                })
              : selectedConnection
                ? t('sessionMcp.ui.selectedConnectionGrant', 'Effective tools and skills granted to {value1}.', {
                    value1: selectedConnection.name,
                  })
                : t(
                    'sessionMcp.ui.toolsGrantedToThisSessionSRemoteConnections',
                    "Tools granted to this session's remote connections.",
                  )}
          </p>
          {toolPrefix ? (
            <p className="mt-1" data-testid="session-mcp-remote-prefix">
              {t('sessionMcp.ui.remoteNamesStartWith', 'remote names start with')}{' '}
              <code className="text-po-text">{toolPrefix}_</code>
            </p>
          ) : null}
          <output aria-live="polite">
            {copyState === 'failed'
              ? t(
                  'sessionMcp.ui.copyingThePromptWasBlockedAllowClipboardAccess',
                  'copying the prompt was blocked. allow clipboard access and try again.',
                )
              : ''}
            {copyState === 'copied' ? t('sessionMcp.ui.promptCopied', 'prompt copied.') : ''}
          </output>
        </div>
        <Input
          aria-label={t('sessionMcp.ui.searchMCPTools', 'Search MCP tools')}
          placeholder={t('sessionMcp.ui.searchTools', 'search tools...')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <McpError state={state} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4" aria-busy={state.loading}>
        {state.snapshot === undefined && state.loading ? (
          <LoadingState label={t('sessionMcp.ui.loadingTools', 'Loading tools...')} className="py-5" />
        ) : !state.snapshot?.available ? (
          <EmptyState
            title={t('sessionMcp.ui.noActiveMCPConnection', 'no active MCP connection')}
            description={t(
              'sessionMcp.ui.historyIsRetainedAvailableToolsReturnWhenThe',
              'History is retained. Available tools return when the session and its remote connection are active.',
            )}
            className="py-5"
          />
        ) : filtered.length === 0 && filteredSkills.length === 0 ? (
          <EmptyState
            title={
              query
                ? t('sessionMcp.ui.noMatchingTools', 'no matching tools')
                : t('sessionMcp.ui.noToolsGranted', 'no tools granted')
            }
            description={
              query
                ? t('sessionMcp.ui.tryADifferentToolName', 'Try a different tool name.')
                : t(
                    'sessionMcp.ui.thisConnectionDoesNotCurrentlyGrantAnyTools',
                    'This connection does not currently grant any tools.',
                  )
            }
            className="py-5"
          />
        ) : (
          <div className="flex flex-col gap-4 py-2">
            {filtered.length > 0 ? (
              <Accordion type="multiple">
                {filtered.map((tool) => (
                  <AccordionItem key={tool.name} value={tool.name}>
                    <AccordionTrigger className="py-3">
                      <span className="min-w-0 break-all font-mono text-base font-semibold text-po-hi">
                        {toolPrefix ? `${toolPrefix}_${tool.name}` : tool.name}
                      </span>
                    </AccordionTrigger>
                    <AccordionContent className="space-y-3 pb-3">
                      <p className="whitespace-pre-wrap break-words text-base leading-relaxed">{tool.description}</p>
                      {tool.connections.length > 0 ? (
                        <p className="text-sm text-po-dim">{tool.connections.join(', ')}</p>
                      ) : null}
                      <SectionLabel>{t('sessionMcp.ui.inputSchema', 'input schema')}</SectionLabel>
                      <div className="max-h-64 overflow-auto">
                        <CodeBlock text={JSON.stringify(tool.inputSchema, null, 2)} className="language-json" />
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                ))}
              </Accordion>
            ) : null}
            {filteredSkills.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-po-border-soft pt-3" data-testid="session-mcp-skills">
                <div className="flex items-center justify-between gap-2">
                  <SectionLabel>{t('sessionMcp.ui.availableSkills', 'Available skills')}</SectionLabel>
                  <Badge size="xs">{filteredSkills.length}</Badge>
                </div>
                <ul className="flex flex-col gap-2">
                  {filteredSkills.map((skill) => (
                    <li key={skill.name} className="rounded-md border border-po-border px-3 py-2 text-sm">
                      <p className="font-mono font-semibold text-po-hi">{skill.name}</p>
                      <p className="mt-0.5 text-xs text-po-dim">{skill.description}</p>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

/** The session the host targets, read for its workspace-scoped routes. */
function useTargetSessionMcp({ sessionId, sessionContext }: WebPluginSlotProps): SessionMcpViewState {
  return useSessionMcp(sessionContext?.workspaceId, sessionId ?? undefined);
}

/** The MCP tab: the call history of the session's remote clients. */
export function SessionMcpHistoryPanel(props: WebPluginSlotProps) {
  return <SessionMcp key={props.sessionId} state={useTargetSessionMcp(props)} />;
}

/** The MCP dock face: the tools the session's remote clients may call. */
export function SessionMcpToolsPanel(props: WebPluginSlotProps) {
  return <SessionMcpTools key={props.sessionId} state={useTargetSessionMcp(props)} />;
}

/** Draws nothing; keeps the focused session's MCP state current so its tab and face appear. */
export function SessionMcpWatcher(props: WebPluginSlotProps) {
  useTargetSessionMcp(props);
  return null;
}
