import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { uiStateFor } from '../../../../(frontend)/_lib/uiState';

export default defineFill({
  data: {
    id: 'open-connect-mcp',
    label: 'Open Connect MCP',
    matches(node: { readonly mcpDirection?: string }) {
      return node.mcpDirection === 'inbound';
    },
    run(_node: unknown, props: WebPluginSlotProps) {
      const workspaceId = props.workspaceId ?? props.sessionContext?.workspaceId;
      const sessionId = props.sessionId ?? props.sessionContext?.sessionId;
      if (!workspaceId || !sessionId || sessionId.includes('/')) return;
      uiStateFor<{ sessionId: string; workspaceId: string } | null>('session-mcp/connect', null).setState(() => ({
        sessionId,
        workspaceId,
      }));
    },
  },
});
