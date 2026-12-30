import type { RegistryClient } from '@agimon-ai/po-registry-client';
import type { Server as McpServer } from '@modelcontextprotocol/server';
import { Context, type Path } from 'effect';

export interface ProxyFileStats {
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid?: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface ProxyDirent {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface ProxyFileHandle {
  readFile(encoding: 'utf8' | 'utf-8'): Promise<string>;
  readFile(): Promise<Uint8Array>;
  writeFile(data: string | Uint8Array, options?: { encoding?: 'utf8' | 'utf-8' } | 'utf8' | 'utf-8'): Promise<void>;
  truncate(len?: number): Promise<void>;
  stat(): Promise<ProxyFileStats>;
  close(): Promise<void>;
}

export interface ProxyFileWatchEvent {
  readonly eventType: string;
  readonly filename: string | null;
}

export interface ProxyFileSystem {
  readonly constants: {
    readonly R_OK: number;
  };
  access(filePath: string, mode?: number): Promise<void>;
  chmod(filePath: string, mode: number): Promise<void>;
  lstat(filePath: string): Promise<ProxyFileStats>;
  mkdir(filePath: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  mkdtemp(prefix: string): Promise<string>;
  open(filePath: string, flags: string, mode?: number): Promise<ProxyFileHandle>;
  readdir(dirPath: string): Promise<string[]>;
  readdir(dirPath: string, options: { withFileTypes: true }): Promise<ProxyDirent[]>;
  readFile(filePath: string, encoding: 'utf8' | 'utf-8'): Promise<string>;
  readFile(filePath: string): Promise<Uint8Array>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(filePath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  stat(filePath: string): Promise<ProxyFileStats>;
  unlink(filePath: string): Promise<void>;
  utimes(filePath: string, atime: Date | number, mtime: Date | number): Promise<void>;
  watch(
    targetPath: string,
    options?: { recursive?: boolean; signal?: AbortSignal },
  ): AsyncIterable<ProxyFileWatchEvent>;
  writeFile(
    filePath: string,
    data: string | Uint8Array,
    options?: { encoding?: 'utf8' | 'utf-8'; mode?: number; flag?: string } | 'utf8' | 'utf-8',
  ): Promise<void>;
}

export interface ProxyCrypto {
  sha1Hex(data: string | Uint8Array): string;
  sha256(data: string | Uint8Array): Uint8Array;
  sha256Hex(data: string | Uint8Array): string;
  randomBytes(size: number): Uint8Array;
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  encryptAes256Gcm(plaintext: string, key: Uint8Array, iv: Uint8Array): { ciphertext: string; tag: string };
  decryptAes256Gcm(ciphertext: string, key: Uint8Array, iv: Uint8Array, tag: Uint8Array): string;
}

export interface ProxyAsyncContext<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

export interface ProxyReadableStream {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

export interface ProxyChildProcess {
  readonly pid?: number;
  readonly stdout?: ProxyReadableStream | null;
  readonly stderr?: ProxyReadableStream | null;
  unref(): void;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface ProxySpawnOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly detached?: boolean;
  readonly shell?: boolean;
  readonly stdio?: 'ignore' | 'pipe' | ReadonlyArray<'ignore' | 'pipe'>;
}

export interface ProxyProcess {
  readonly pid: number;
  readonly platform: string;
  readonly execPath: string;
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  cwd(): string;
  getuid?(): number;
  kill(pid: number, signal?: number | string): boolean;
  exit(code?: number): never;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  readonly stdout: { write(chunk: string): boolean };
  readonly stdin: {
    on(event: 'end' | 'close', listener: () => void): unknown;
  };
  spawn(command: string, args: ReadonlyArray<string>, options?: ProxySpawnOptions): ProxyChildProcess;
}

export interface ProxyHttpRequest {
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface ProxyHttpResponse {
  readonly headersSent: boolean;
  writeHead(statusCode: number, headers?: Record<string, string | string[] | number>): ProxyHttpResponse;
  end(chunk?: string | Uint8Array): ProxyHttpResponse;
}

export type ProxyHttpRequestListener = (req: ProxyHttpRequest, res: ProxyHttpResponse) => void;
export type ProxyHttpAsyncRequestListener = (req: ProxyHttpRequest, res: ProxyHttpResponse) => Promise<void>;
export type ProxyHttpFetch = (request: Request) => Response | Promise<Response>;

export interface ProxyHttpMcpHandler {
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface ProxyHttpMcpAdapterOptions {
  readonly onerror?: (error: Error) => void;
}

export interface ProxyHttpServer {
  listen(port: number, host: string, callback?: () => void): unknown;
  close(callback?: (error?: Error) => void): unknown;
  address(): string | { readonly port: number } | null;
  unref(): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ProxyHttp {
  createServer(listener: ProxyHttpRequestListener): ProxyHttpServer;
  createFetchListener(fetch: ProxyHttpFetch): ProxyHttpAsyncRequestListener;
  createMcpRequestHandler(
    handler: ProxyHttpMcpHandler,
    options?: ProxyHttpMcpAdapterOptions,
  ): ProxyHttpAsyncRequestListener;
}

export interface ProxyStdioServerHandle {
  close(): Promise<void>;
}

export interface ProxyStdioOptions {
  readonly legacy?: 'serve' | 'reject';
  readonly onerror?: (error: Error) => void;
  readonly maxSubscriptions?: number;
}

export interface ProxyStdio {
  serve(factory: () => McpServer | Promise<McpServer>, options?: ProxyStdioOptions): ProxyStdioServerHandle;
}

export interface ProxyHostService {
  readonly registry: RegistryClient;
  readonly fs: ProxyFileSystem;
  readonly path: Path.Path;
  readonly crypto: ProxyCrypto;
  readonly http: ProxyHttp;
  readonly stdio: ProxyStdio;
  readonly process: ProxyProcess;
  readonly createAsyncContext: <T>() => ProxyAsyncContext<T>;
  readonly homeDirectory: () => string;
  readonly temporaryDirectory: () => string;
}

/**
 * Effect service contract for host capabilities in `@agimon-ai/po-mcp-proxy`.
 *
 * Library code receives this contract through injection or the Effect context. The standalone Node
 * adapter lives solely under `src/bin/nodeHost.ts`.
 */
export const ProxyHost = Context.Service<ProxyHostService>('po-mcp-proxy/host');

/** Returns the injected host or throws explicitly when a composition root omitted it. */
export function requireProxyHost(host: ProxyHostService | undefined): ProxyHostService {
  if (!host) {
    throw new Error('ProxyHost is required. Pass an injected host or wire createNodeProxyHost() from src/bin.');
  }
  return host;
}
