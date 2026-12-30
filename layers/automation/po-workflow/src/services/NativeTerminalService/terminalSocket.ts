import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { join } from '../workflowHost/path';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { WorkflowNativeTerminal } from './types';

export interface ServeTerminalOptions {
  service: WorkflowNativeTerminal;
  runKey: string;
  socketPath: string;
  onNotice?: (message: string) => void;
}
export interface TerminalSocketServer {
  close(): Promise<void>;
}
export type TerminalSocketOp = 'snapshot' | 'write' | 'resize';
export interface TerminalSocketRequest {
  op: TerminalSocketOp;
  data?: string;
  columns?: number;
  rows?: number;
}
export interface TerminalSocketResponse {
  ok: boolean;
  lines?: string[];
  error?: string;
}

/** Unix socket paths are capped at 104 bytes on macOS; a long admitted root falls back to the host temp dir. */
const SOCKET_PATH_LIMIT = 100;

export function terminalSocketPath(workspace: string, runKey: string, root: string, tempDir = root): string {
  const digest = sha256(`${workspace}/${runKey}`).slice(0, 24);
  const preferred = join(root, 'workflow-mcp-terminals', `${digest}.sock`);
  if (new TextEncoder().encode(preferred).byteLength <= SOCKET_PATH_LIMIT) return preferred;
  const fallback = join(tempDir, `workflow-mcp-${digest}.sock`);
  if (new TextEncoder().encode(fallback).byteLength <= SOCKET_PATH_LIMIT) return fallback;
  // Without TMPDIR the fallback is the session directory. Fit all 96 digest bits in 16 bytes.
  const bytes = digest.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  const compact = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_');
  return join(tempDir, `${compact}.sock`);
}
export function serveNativeTerminal(
  runtime: WorkflowRuntimeContext,
  options: ServeTerminalOptions,
): Promise<TerminalSocketServer> {
  return runtime.workflowHost.serveTerminal(options);
}
export function connectNativeTerminal(runtime: WorkflowRuntimeContext) {
  return runtime.workflowHost.connectTerminal();
}
