import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { SheetBody, SheetDescription } from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useState } from 'react';

import type { SessionMcpClient } from '../../../types/sessionMcp';
import { listClients, revokeClient } from '../_lib/sessionMcpWire';
import { type SessionMcpClientsModel, SessionMcpClientsView } from './SessionMcpClientsView.native';

/** The Insert sheet page, drawn from data only so the story and the app share it. */
export function SessionMcpInsertView(model: SessionMcpClientsModel) {
  const t = useT();
  return (
    <SheetBody>
      <SheetDescription>
        {t(
          'sessionMcp.ui.chatgptAndOtherMCPClientsWorkingInsideThis',
          'ChatGPT and other MCP clients working inside this session.',
        )}
      </SheetDescription>
      <SessionMcpClientsView {...model} />
    </SheetBody>
  );
}

/** Reads and revokes this session's clients through the request the app binds to the session's own computer. */
export function SessionMcpInsertPanel({ sessionId, dashboardApi }: WebPluginSlotProps) {
  const request = dashboardApi?.request;
  const workspaceId = dashboardApi?.workspaceId;
  const [clients, setClients] = useState<SessionMcpClient[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (request === undefined || workspaceId === undefined || sessionId === null) return;
    setLoading(true);
    try {
      const result = await listClients(request, workspaceId, sessionId);
      if ('error' in result) setError(result.error);
      else {
        setError('');
        setClients(result.clients);
      }
    } finally {
      setLoading(false);
    }
  }, [request, workspaceId, sessionId]);

  // The page mounts only when opened, so each open reads a current list.
  useEffect(() => {
    void load();
  }, [load]);

  if (request === undefined || workspaceId === undefined || sessionId === null) return null;
  return (
    <SessionMcpInsertView
      {...(clients ? { clients } : {})}
      loading={loading}
      error={error}
      busy={busy}
      onRetry={() => void load()}
      revoke={(client) => {
        if (busy) return;
        setBusy(true);
        setError('');
        void revokeClient(request, workspaceId, sessionId, client.clientId)
          .then(async (result) => {
            if ('error' in result) setError(result.error);
            else await load();
          })
          .finally(() => setBusy(false));
      }}
    />
  );
}
