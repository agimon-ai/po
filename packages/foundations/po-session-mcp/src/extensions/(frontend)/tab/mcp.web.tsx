import { defineTab } from '@agimon-ai/po-core/web';

import { SessionMcpHistoryPanel } from '../_components/SessionMcp';
import { useSessionMcpEnabled } from '../_lib/useSessionMcp';

/** Shown once the session has remote MCP clients; its route still opens without them. */
export default defineTab({ label: 'MCP', panel: SessionMcpHistoryPanel, useVisible: useSessionMcpEnabled });
