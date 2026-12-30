import { useT, type RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  EmptyState,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useState } from 'react';

import { MoveStableServerSection } from '../../../../(frontend)/_components/MoveStableServerSection';
import { deleteSessionMcpServer, listSessionMcpServers } from '../../../../(frontend)/_lib/sessionMcpApi';
import type { SessionMcpServer } from '../../../../../types/sessionMcp';

type ListingState =
  | { status: 'loading' }
  | { status: 'ready'; servers: SessionMcpServer[] }
  | { status: 'permission-denied'; error: string }
  | { status: 'error'; error: string };

function shortId(id: string): string {
  return id.slice(0, 8);
}

export function WorkspaceStableMcpPanel({ repository }: RepositorySettingsPanelProps) {
  const workspaceId = repository?.id;
  const t = useT();
  const [listing, setListing] = useState<ListingState>({ status: 'loading' });
  const [movingServerId, setMovingServerId] = useState<string>();
  const [deletingServerId, setDeletingServerId] = useState<string>();
  const [busyServerId, setBusyServerId] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [mutationError, setMutationError] = useState<string>();
  const [copiedId, setCopiedId] = useState<string>();

  const load = useCallback(async () => {
    if (!workspaceId) return;
    setListing({ status: 'loading' });
    const result = await listSessionMcpServers(workspaceId);
    if ('error' in result) {
      if (/permission|forbidden|unauthorized|401|403/i.test(result.error)) {
        setListing({ status: 'permission-denied', error: result.error });
      } else {
        setListing({ status: 'error', error: result.error });
      }
      return;
    }
    setListing({ status: 'ready', servers: result.servers });
  }, [workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  if (!workspaceId) {
    return (
      <SettingsSection data-testid="workspace-stable-mcp-panel">
        <EmptyState
          title={t(
            'sessionMcp.ui.pickWorkspaceForStableServers',
            'Select a workspace to manage stable Session MCP addresses.',
          )}
        />
      </SettingsSection>
    );
  }

  async function confirmDelete(server: SessionMcpServer): Promise<void> {
    if (!workspaceId || busyServerId) return;
    setBusyServerId(server.serverId);
    setMutationError(undefined);
    setNotice(undefined);
    try {
      const result = await deleteSessionMcpServer(workspaceId, server.serverId, {
        expectedBindingRevision: server.bindingRevision,
        expectedClientIds: server.clients.map((client) => client.clientId),
      });
      if ('error' in result) {
        setMutationError(result.error);
        setDeletingServerId(undefined);
        await load();
        return;
      }
      setDeletingServerId(undefined);
      setNotice(
        t('sessionMcp.ui.stableServerDeleted', 'Deleted stable server {value1}.', {
          value1: shortId(server.serverId),
        }),
      );
      await load();
    } finally {
      setBusyServerId(undefined);
    }
  }

  async function copyUrl(server: SessionMcpServer): Promise<void> {
    if (!server.mcpUrl) return;
    if (navigator.clipboard === undefined) {
      setMutationError(
        t(
          'sessionMcp.ui.copyingWasBlockedSelectTheValueAboveTo',
          'Copying was blocked. Select the value above to copy it by hand.',
        ),
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(server.mcpUrl);
      setCopiedId(server.serverId);
      setMutationError(undefined);
    } catch {
      setCopiedId(undefined);
      setMutationError(
        t(
          'sessionMcp.ui.copyingWasBlockedSelectTheValueAboveTo',
          'Copying was blocked. Select the value above to copy it by hand.',
        ),
      );
    }
  }

  return (
    <SettingsSection data-testid="workspace-stable-mcp-panel">
      {/* The settings page already names this surface; the header only labels the list and holds its refresh. */}
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('sessionMcp.ui.addressesTitle', 'Addresses')}</SettingsSectionTitle>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={listing.status === 'loading'}
          onClick={() => void load()}
        >
          {t('sessionMcp.ui.refresh', 'Refresh')}
        </Button>
      </SettingsSectionHeader>

      {notice ? (
        <output className="text-sm text-po-dim" role="status">
          {notice}
        </output>
      ) : null}
      {mutationError ? (
        <p role="alert" className="text-sm text-po-red">
          {mutationError}
        </p>
      ) : null}

      {listing.status === 'loading' ? (
        <SettingsCard>
          <SettingsRow role="status" aria-busy>
            <SettingsRowText>
              <SettingsRowTitle>
                {t('sessionMcp.ui.loadingStableServers', 'Loading stable Session MCP addresses...')}
              </SettingsRowTitle>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      ) : listing.status === 'permission-denied' ? (
        <SettingsCard>
          <SettingsRow role="alert">
            <SettingsRowText>
              <SettingsRowTitle>{t('sessionMcp.ui.permissionDenied', 'Permission required')}</SettingsRowTitle>
              <SettingsRowDescription>{listing.error}</SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      ) : listing.status === 'error' ? (
        <SettingsCard>
          <SettingsRow role="alert">
            <SettingsRowText>
              <SettingsRowTitle>
                {t('sessionMcp.ui.stableServersLoadError', 'Could not load stable addresses')}
              </SettingsRowTitle>
              <SettingsRowDescription>{listing.error}</SettingsRowDescription>
            </SettingsRowText>
            <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
              {t('sessionMcp.ui.retry', 'retry')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      ) : listing.servers.length === 0 ? (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('sessionMcp.ui.noStableAddresses', 'No stable addresses yet')}</SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'sessionMcp.ui.noStableAddressesHint',
                  'Create one from Session menu -> Connect MCP to keep one URL across sessions.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      ) : (
        <SettingsCard asChild>
          <ul className="flex flex-col divide-y divide-po-border">
            {listing.servers.map((server) => {
              const targetLabel =
                server.targetStatus === 'live' && server.targetSessionName
                  ? server.targetSessionName
                  : t('sessionMcp.ui.targetUnavailable', 'Target unavailable · {value1}', {
                      value1: shortId(server.targetSessionId),
                    });
              const isMoving = movingServerId === server.serverId;
              const isDeleting = deletingServerId === server.serverId;
              const isBusy = busyServerId === server.serverId;
              return (
                <li key={server.serverId} className="flex flex-col gap-3 px-5 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-po-hi">
                          {t('sessionMcp.ui.serverTag', 'Server {value1}', { value1: shortId(server.serverId) })}
                        </span>
                        <Badge size="xs">{targetLabel}</Badge>
                        <Badge size="xs">
                          {t('sessionMcp.ui.clientCount', '{count} clients', { count: server.clients.length })}
                        </Badge>
                        <Badge size="xs">
                          {t('sessionMcp.ui.bindingRev', 'rev {value1}', { value1: String(server.bindingRevision) })}
                        </Badge>
                      </div>
                      {server.mcpUrl ? (
                        <code className="break-all font-mono text-xs text-po-dim">{server.mcpUrl}</code>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-1.5">
                      {server.mcpUrl ? (
                        <Button type="button" size="xs" variant="outline" onClick={() => void copyUrl(server)}>
                          {copiedId === server.serverId
                            ? t('sessionMcp.ui.copied_8e3df', 'Copied')
                            : t('sessionMcp.ui.copy_af74f', 'Copy')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => {
                          setDeletingServerId(undefined);
                          setMovingServerId(isMoving ? undefined : server.serverId);
                        }}
                      >
                        {t('sessionMcp.ui.move', 'Move')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="danger-outline"
                        disabled={isBusy}
                        onClick={() => {
                          setMovingServerId(undefined);
                          setDeletingServerId(isDeleting ? undefined : server.serverId);
                        }}
                      >
                        {t('sessionMcp.ui.delete', 'Delete')}
                      </Button>
                    </div>
                  </div>

                  {isMoving ? (
                    <MoveStableServerSection
                      workspaceId={workspaceId}
                      server={server}
                      onClose={() => setMovingServerId(undefined)}
                      onMoved={async (_destId, destName) => {
                        setNotice(
                          t('sessionMcp.ui.serverMoved', 'Server moved to {value1}. Its URL stayed unchanged.', {
                            value1: destName,
                          }),
                        );
                        setMovingServerId(undefined);
                        await load();
                      }}
                    />
                  ) : null}

                  {isDeleting ? (
                    <div
                      data-testid={`delete-stable-server-${server.serverId}`}
                      className="flex flex-col gap-2 rounded-lg border border-po-border bg-po-bg p-3 text-sm"
                    >
                      <p className="font-semibold text-po-hi">
                        {t('sessionMcp.ui.confirmDeleteStableServer', 'Delete stable server {value1}?', {
                          value1: shortId(server.serverId),
                        })}
                      </p>
                      <p className="text-xs text-po-dim">
                        {t(
                          'sessionMcp.ui.deleteStableServerImpact',
                          'Target: {target} (rev {rev}). Revokes {count} connected clients and closes their per-conversation child sessions.',
                          {
                            target: targetLabel,
                            rev: String(server.bindingRevision),
                            count: server.clients.length,
                          },
                        )}
                      </p>
                      {server.clients.length > 0 ? (
                        <ul className="list-disc pl-4 text-xs text-po-dim">
                          {server.clients.map((client) => (
                            <li key={client.clientId}>{client.name}</li>
                          ))}
                        </ul>
                      ) : null}
                      <div className="flex justify-end gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => setDeletingServerId(undefined)}
                        >
                          {t('sessionMcp.ui.cancel', 'Cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="danger-outline"
                          disabled={isBusy}
                          onClick={() => void confirmDelete(server)}
                        >
                          {t('sessionMcp.ui.confirmDelete', 'Delete server')}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
