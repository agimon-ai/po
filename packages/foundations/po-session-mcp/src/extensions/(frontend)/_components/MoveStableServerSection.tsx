import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button, Input } from '@agimon-ai/po-web-components';
import { useMemo, useState } from 'react';

import type { SessionMcpServer, SessionMcpServerMovePreview } from '../../../types/sessionMcp';
import { moveSessionMcpServer, previewSessionMcpServerMove } from '../_lib/sessionMcpApi';

export interface MoveStableServerSectionProps {
  workspaceId: string;
  server: SessionMcpServer;
  listSessions?: WebPluginSlotProps['listSessions'];
  openSession?: WebPluginSlotProps['openSession'];
  onClose: () => void;
  onMoved: (destinationSessionId: string, destinationName: string) => Promise<void> | void;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

export function MoveStableServerSection({
  workspaceId,
  server,
  listSessions,
  openSession,
  onClose,
  onMoved,
}: MoveStableServerSectionProps) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [destinationSessionId, setDestinationSessionId] = useState('');
  const [preview, setPreview] = useState<SessionMcpServerMovePreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [movedTo, setMovedTo] = useState<{ sessionId: string; name: string }>();

  const candidateSessions = useMemo(() => {
    if (!listSessions) return undefined;
    return listSessions().filter((session) => {
      if (session.id === server.targetSessionId) return false;
      if (session.id.includes('/')) return false;
      return true;
    });
  }, [listSessions, server.targetSessionId]);

  const filteredSessions = useMemo(() => {
    if (!candidateSessions) return undefined;
    const needle = search.trim().toLowerCase();
    if (!needle) return candidateSessions;
    return candidateSessions.filter(
      (session) =>
        session.name.toLowerCase().includes(needle) ||
        session.id.toLowerCase().includes(needle) ||
        (session.detail?.toLowerCase().includes(needle) ?? false),
    );
  }, [candidateSessions, search]);

  async function requestPreview(targetId: string): Promise<void> {
    const trimmed = targetId.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(undefined);
    setMovedTo(undefined);
    try {
      const result = await previewSessionMcpServerMove(workspaceId, server.serverId, trimmed);
      if ('error' in result) {
        setError(result.error);
        setPreview(undefined);
        return;
      }
      setPreview(result.preview);
    } finally {
      setBusy(false);
    }
  }

  async function confirmMove(): Promise<void> {
    if (!preview || busy || preview.busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await moveSessionMcpServer(workspaceId, server.serverId, {
        destinationSessionId: preview.destination.sessionId,
        expectedBindingRevision: preview.bindingRevision,
        ...(preview.source.revision === undefined ? {} : { expectedSourceRevision: preview.source.revision }),
        expectedDestinationRevision: preview.destination.revision,
        expectedImpactToken: preview.impactToken,
      });
      if ('error' in result) {
        setError(result.error);
        setPreview(undefined);
        return;
      }
      const dest = { sessionId: preview.destination.sessionId, name: preview.destination.name };
      setMovedTo(dest);
      setPreview(undefined);
      await onMoved(dest.sessionId, dest.name);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid={`move-stable-server-${server.serverId}`}
      className="flex flex-col gap-3 rounded-lg border border-po-border bg-po-bg p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-po-hi">
          {t('sessionMcp.ui.moveServerHeading', 'Move stable server {value1}', { value1: shortId(server.serverId) })}
        </p>
        <Button type="button" size="xs" variant="ghost" onClick={onClose}>
          {t('sessionMcp.ui.close', 'Close')}
        </Button>
      </div>

      {movedTo ? (
        <div role="status" className="flex flex-col gap-2 rounded-md border border-po-border bg-po-deep p-2.5 text-sm">
          <p className="text-po-hi">
            {t('sessionMcp.ui.serverMoved', 'Server moved to {value1}. Its URL stayed unchanged.', {
              value1: movedTo.name,
            })}
          </p>
          {openSession ? (
            <div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="move-open-destination"
                onClick={() => openSession(movedTo.sessionId)}
              >
                {t('sessionMcp.ui.openDestinationSession', 'Open destination session')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}

      {!preview && !movedTo ? (
        <div className="flex flex-col gap-2">
          {candidateSessions === undefined ? (
            <>
              <p className="text-xs text-po-dim">
                {t(
                  'sessionMcp.ui.sessionListUnavailable',
                  'Session picker is unavailable here. Enter the destination session ID manually.',
                )}
              </p>
              <Input
                aria-label={t('sessionMcp.ui.destinationSessionId', 'Destination session ID')}
                placeholder={t('sessionMcp.ui.destinationSessionIdPlaceholder', 'Destination session ID')}
                value={destinationSessionId}
                onChange={(event) => setDestinationSessionId(event.target.value)}
              />
            </>
          ) : candidateSessions.length === 0 ? (
            <p className="text-sm text-po-dim">
              {t('sessionMcp.ui.noOtherLiveSessions', 'No other live sessions in this workspace.')}
            </p>
          ) : (
            <>
              <Input
                type="search"
                aria-label={t('sessionMcp.ui.searchDestinationSession', 'Search destination sessions')}
                placeholder={t('sessionMcp.ui.searchSessionsPlaceholder', 'Search live sessions...')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <ul
                aria-label={t('sessionMcp.ui.destinationSessions', 'Destination sessions')}
                className="flex max-h-40 flex-col gap-1 overflow-y-auto"
              >
                {(filteredSessions ?? []).map((session) => {
                  const selected = destinationSessionId === session.id;
                  return (
                    <li key={session.id}>
                      <Button
                        type="button"
                        size="xs"
                        variant={selected ? 'primary' : 'ghost'}
                        className="w-full justify-between"
                        onClick={() => setDestinationSessionId(session.id)}
                      >
                        <span className="truncate">{session.name}</span>
                        <span className="font-mono text-xs opacity-75">{shortId(session.id)}</span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || destinationSessionId.trim() === ''}
              onClick={() => void requestPreview(destinationSessionId)}
            >
              {t('sessionMcp.ui.reviewMove', 'Review move')}
            </Button>
          </div>
        </div>
      ) : null}

      {preview ? (
        <div className="flex flex-col gap-2.5 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-xs text-po-dim">
            <span>
              {preview.source.live
                ? preview.source.name
                : t('sessionMcp.ui.targetUnavailable', 'Target unavailable · {value1}', {
                    value1: shortId(preview.source.sessionId),
                  })}
            </span>
            <span>{t('sessionMcp.ui.moveToArrow', 'to')}</span>
            <span className="font-semibold text-po-hi">{preview.destination.name}</span>
            <Badge size="xs">
              {t('sessionMcp.ui.bindingRev', 'rev {value1}', { value1: String(preview.bindingRevision) })}
            </Badge>
          </div>
          <p className="text-xs text-po-dim">
            {t(
              'sessionMcp.ui.moveConversationChildrenNote',
              'Existing per-conversation child sessions stay on the source session. New conversations route to the destination session.',
            )}
          </p>
          <p className="text-xs text-po-dim">
            {t('sessionMcp.ui.affectedClientsCount', 'Affected clients: {count}', {
              count: preview.affectedClients.length,
            })}
            {preview.changes.oauthReauthRequired
              ? ` · ${t('sessionMcp.ui.oauthReauthNote', 'OAuth clients may need to reauthorize.')}`
              : ''}
          </p>
          {preview.busy ? (
            <p role="alert" className="text-xs text-po-red">
              {t('sessionMcp.ui.serverBusyWait', 'Active MCP calls are running on this server. Wait before moving.')}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPreview(undefined)}>
              {t('sessionMcp.ui.back', 'Back')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || preview.busy}
              onClick={() => void confirmMove()}
            >
              {t('sessionMcp.ui.confirmMove', 'Move server')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
