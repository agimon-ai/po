import { defineDockFace } from '@agimon-ai/po-core/web';
import { ServerIcon } from '@agimon-ai/po-web-components';

import { SessionMcpToolsPanel } from '../_components/SessionMcp';
import { isSessionMcpEnabled, sessionMcpEnabled } from '../_lib/useSessionMcp';

/** First among plugin faces, where the host's own MCP face sat. */
export default defineDockFace({
  label: 'MCP',
  icon: ServerIcon,
  order: 0,
  panel: SessionMcpToolsPanel,
  visibility: {
    subscribe(listener: () => void) {
      const subscription = sessionMcpEnabled.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    isVisible: isSessionMcpEnabled,
  },
});
