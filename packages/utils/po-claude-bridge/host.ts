// Injected host capabilities for po-claude-bridge.
// Keeps runtime modules free of direct Node builtin imports and ambient globals.

import type { NodeTelemetryHost } from '@agimon-ai/po-logsink/telemetry/node';
export interface BridgeFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf-8'): string;
  lstatSync(path: string, options: { throwIfNoEntry: false }): unknown;
  statSync(path: string): { size: number };
  realpathSync(path: string): string;
  openSync(path: string, flags: 'r'): number;
  fstatSync(fd: number): { size: number };
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
  closeSync(fd: number): void;
}

export interface BridgePath {
  dirname(path: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}

export interface BridgeHost {
  cwd(): string;
  env(): Record<string, string | undefined>;
  homeDir(): string;
  fs: BridgeFs;
  path: BridgePath;
  sha256Hex(value: string): string;
  emitWarning?: (message: string) => void;
  onBeforeExit?: (listener: () => void) => void;
  createTelemetryHost?: (options: { cwd?: () => string; env: Record<string, string | undefined> }) => NodeTelemetryHost;
}

export type AgentsMdHost = Pick<BridgeHost, 'cwd' | 'homeDir' | 'fs' | 'path'>;
export type ConfigHost = Pick<BridgeHost, 'homeDir' | 'fs' | 'path'>;
export type TailFs = Pick<BridgeFs, 'openSync' | 'fstatSync' | 'readSync' | 'closeSync'>;
export type VerifyFs = Pick<BridgeFs, 'statSync' | 'openSync' | 'fstatSync' | 'readSync' | 'closeSync'>;
export type SessionStoreHost = Pick<BridgeHost, 'env' | 'fs' | 'sha256Hex'>;
export type LoggerHost = Pick<BridgeHost, 'cwd' | 'env' | 'emitWarning' | 'onBeforeExit' | 'createTelemetryHost'>;
