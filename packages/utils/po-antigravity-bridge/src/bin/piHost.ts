import type { BridgeHost } from '../../host.js';
import { spawnNodeAgyProcess } from './acpHost.js';
import { createNodeBridgeFileSystem } from './fsHost.js';
import { createNodeMcpCapabilities } from './mcpHost.js';

const beforeExitListeners = new Set<() => void | Promise<void>>();
let beforeExitWired = false;

/** Node composition root for standalone Pi extension loading. */
export const piHost: BridgeHost = {
  cwd: () => process.cwd(),
  env: () => process.env,
  emitWarning: (message) => process.emitWarning(message),
  onBeforeExit: (listener) => {
    beforeExitListeners.add(listener);
    if (beforeExitWired) return;
    beforeExitWired = true;
    process.once('beforeExit', () => {
      for (const each of beforeExitListeners) void each();
    });
  },
  spawnProcess: spawnNodeAgyProcess,
  fs: createNodeBridgeFileSystem(),
  mcp: createNodeMcpCapabilities(),
};
