import { formatMessage } from '@agimon-ai/po-core/locale';

import type { McpCommandTarget } from '../../types/mcp';

/** One line per server: its state, and how many tools it currently offers. */
export function formatStatus(
  session: McpCommandTarget,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
): string {
  const { servers } = session.getSnapshot();
  if (servers.length === 0) return t('mcp.command.noServers', 'No MCP servers are configured for this session.');
  const checkSettings = () => t('mcp.notice.checkSettings', 'Check your MCP settings and try again.');
  const lines = servers.map((server) => {
    const states: Record<string, string> = {
      connected: t('mcp.command.stateConnected', 'connected'),
      connecting: t('mcp.command.stateConnecting', 'connecting'),
      degraded: t('mcp.command.stateDegraded', 'degraded'),
      'needs-auth': t('mcp.command.stateNeedsauth', 'needs-auth'),
      disconnected: t('mcp.command.stateDisconnected', 'disconnected'),
      failed: t('mcp.command.stateFailed', 'failed'),
      disabled: t('mcp.command.stateDisabled', 'disabled'),
      'not-connected': t('mcp.command.stateNotconnected', 'not-connected'),
    };
    const detail = server.error ? ` (${checkSettings()})` : '';
    return t('mcp.command.serverStatus', '{server}: {state} · {count} tools{detail}', {
      server: server.name,
      state: states[server.state] ?? server.state,
      count: server.tools.length,
      detail,
    });
  });
  if (session.getDiagnostics().length) lines.push(checkSettings());
  return lines.join('\n');
}
