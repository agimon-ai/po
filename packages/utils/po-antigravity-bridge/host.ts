// Injected host capabilities for po-antigravity-bridge.
// Keeps runtime modules free of direct Node builtin imports and ambient globals.

import type { AgyProcessSpawner } from './acp.js';
import type { BridgeFileSystem } from './fs.js';
import type { McpServerCapabilities } from './mcp-server.js';

export interface BridgeHost {
  cwd(): string;
  env(): Record<string, string | undefined>;
  emitWarning?: (message: string) => void;
  onBeforeExit?: (listener: () => void | Promise<void>) => void;
  spawnProcess?: AgyProcessSpawner;
  fs?: BridgeFileSystem;
  mcp?: McpServerCapabilities;
}
