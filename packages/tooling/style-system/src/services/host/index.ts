import type { McpHttpHandler, Server } from '@modelcontextprotocol/server';
import { Context, Layer } from 'effect';

export interface StyleSystemFileStats {
  readonly size: number;
  readonly mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface StyleSystemDirEntry {
  readonly name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface StyleSystemFileSystemService {
  access(path: string, mode?: number): Promise<void>;
  lstat(path: string): Promise<StyleSystemFileStats>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  readdir(path: string): Promise<string[]>;
  readdir(path: string, options: { withFileTypes: true }): Promise<StyleSystemDirEntry[]>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  readFile(path: string): Promise<Uint8Array>;
  realpath(path: string): Promise<string>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  stat(path: string): Promise<StyleSystemFileStats>;
  writeFile(path: string, data: string | Uint8Array, encoding?: BufferEncoding): Promise<void>;
}

export interface StyleSystemParsedPath {
  readonly root: string;
  readonly dir: string;
  readonly base: string;
  readonly ext: string;
  readonly name: string;
}

export interface StyleSystemPathService {
  readonly sep: string;
  basename(path: string, suffix?: string): string;
  dirname(path: string): string;
  extname(path: string): string;
  isAbsolute(path: string): boolean;
  join(...paths: string[]): string;
  normalize(path: string): string;
  parse(path: string): StyleSystemParsedPath;
  relative(from: string, to: string): string;
  resolve(...paths: string[]): string;
}

export interface StyleSystemOsService {
  homedir(): string;
  tmpdir(): string;
}

export interface StyleSystemSqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
}

export interface StyleSystemSqliteDatabase {
  readonly isOpen: boolean;
  prepare(sql: string): StyleSystemSqliteStatement;
  exec(sql: string): void;
  close(): void;
}

export interface StyleSystemSqliteService {
  open(filename: string): StyleSystemSqliteDatabase;
}

export interface StyleSystemModuleRequire {
  (id: string): unknown;
  resolve(id: string): string;
}

export interface StyleSystemModuleService {
  createRequire(filename: string | URL): StyleSystemModuleRequire;
}

export interface StyleSystemUrlService {
  fileURLToPath(url: string | URL): string;
}

export interface StyleSystemHttpServerAddress {
  readonly port: number;
}

export interface StyleSystemHttpServer {
  once(event: 'error', listener: (error: Error) => void): this;
  listen(port: number, host: string, listeningListener?: () => void): this;
  close(callback?: (error?: Error) => void): this;
  address(): string | StyleSystemHttpServerAddress | null;
}

export interface StyleSystemHttpService {
  createServer<TRequest, TResponse>(requestListener: (req: TRequest, res: TResponse) => void): StyleSystemHttpServer;
}

export interface StyleSystemProcessService {
  cwd(): string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid?: number;
  getuid?(): number;
  exit?(code: number): never;
  setExitCode?(code: number): void;
  onSignal?(signal: 'SIGINT' | 'SIGTERM', listener: () => void): void;
  writeStdout?(chunk: string): void;
  writeStderr?(chunk: string): void;
}

export interface StyleSystemStdioHandle {
  close(): Promise<void>;
}

export interface StyleSystemMcpTransportService {
  createHttpServer(handler: McpHttpHandler, options: { readonly loopback: boolean }): StyleSystemHttpServer;
  serveStdio(factory: () => Server, options: { readonly legacy: 'reject' }): StyleSystemStdioHandle;
}

export interface StyleSystemThumbnailResult {
  readonly bytes: Uint8Array;
  readonly contentType: 'image/webp' | 'image/png';
  readonly format: 'webp' | 'png';
  readonly width: number;
  readonly height: number;
}

export interface StyleSystemThumbnailService {
  encode(
    input: Uint8Array,
    options: { readonly width: number; readonly height: number; readonly quality: number },
  ): Promise<StyleSystemThumbnailResult>;
}

export interface StyleSystemHost {
  readonly fs: StyleSystemFileSystemService;
  readonly path: StyleSystemPathService;
  readonly os: StyleSystemOsService;
  readonly sqlite?: StyleSystemSqliteService;
  readonly module?: StyleSystemModuleService;
  readonly url?: StyleSystemUrlService;
  readonly http?: StyleSystemHttpService;
  readonly mcpTransport?: StyleSystemMcpTransportService;
  readonly thumbnail?: StyleSystemThumbnailService;
  readonly process?: StyleSystemProcessService;
}

export class StyleSystemFileSystem extends Context.Service<StyleSystemFileSystem, StyleSystemFileSystemService>()(
  'StyleSystem/FileSystem',
) {}

export class StyleSystemPath extends Context.Service<StyleSystemPath, StyleSystemPathService>()('StyleSystem/Path') {}

export class StyleSystemOs extends Context.Service<StyleSystemOs, StyleSystemOsService>()('StyleSystem/Os') {}

export type StyleSystemHostTag = StyleSystemFileSystem | StyleSystemPath | StyleSystemOs;

export function makeStyleSystemHostLayer(host: StyleSystemHost): Layer.Layer<StyleSystemHostTag> {
  return Layer.mergeAll(
    Layer.succeed(StyleSystemFileSystem, host.fs),
    Layer.succeed(StyleSystemPath, host.path),
    Layer.succeed(StyleSystemOs, host.os),
  );
}

/** Fail explicitly when a library consumer runs filesystem/path/os work without an injected host. */
export function requireStyleSystemHost(host: StyleSystemHost | undefined, consumer: string): StyleSystemHost {
  if (!host) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.`);
  }
  return host;
}

export function requireStyleSystemSqlite(host: StyleSystemHost, consumer: string): StyleSystemSqliteService {
  if (!host.sqlite) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.sqlite service.`);
  }
  return host.sqlite;
}

export function requireStyleSystemModule(host: StyleSystemHost, consumer: string): StyleSystemModuleService {
  if (!host.module) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.module service.`);
  }
  return host.module;
}

export function requireStyleSystemUrl(host: StyleSystemHost, consumer: string): StyleSystemUrlService {
  if (!host.url) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.url service.`);
  }
  return host.url;
}

export function requireStyleSystemHttp(host: StyleSystemHost, consumer: string): StyleSystemHttpService {
  if (!host.http) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.http service.`);
  }
  return host.http;
}

export function requireStyleSystemProcess(host: StyleSystemHost, consumer: string): StyleSystemProcessService {
  if (!host.process) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.process service.`);
  }
  return host.process;
}

export function requireStyleSystemMcpTransport(
  host: StyleSystemHost,
  consumer: string,
): StyleSystemMcpTransportService {
  if (!host.mcpTransport) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.mcpTransport service.`);
  }
  return host.mcpTransport;
}

export function requireStyleSystemThumbnail(host: StyleSystemHost, consumer: string): StyleSystemThumbnailService {
  if (!host.thumbnail) {
    throw new Error(`${consumer} requires an injected StyleSystemHost.thumbnail service.`);
  }
  return host.thumbnail;
}
