import { defineWebLifecycle } from '@agimon-ai/po-core/web';
import { createElement } from 'react';

import { McpInlineApp } from '../tool/_components/McpInlineApp';
import { startMcpAppRuntime } from '../tool/_lib/mcpAppRuntime';

export default defineWebLifecycle((runtime) => {
  const stop = startMcpAppRuntime(runtime);
  const sessionId = runtime.mount?.scope === 'session' ? runtime.mount.sessionId : null;
  const unregister = runtime.registerMcpAppRenderer?.(({ key, toolCallId }) =>
    createElement(McpInlineApp, { key, sessionId, toolCallId }),
  );
  return () => {
    unregister?.();
    stop();
  };
});
