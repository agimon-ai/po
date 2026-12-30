import type { CallToolResult } from '@modelcontextprotocol/server';
import type { z } from 'zod';

import type { JSON_SCHEMA_TYPES, ToolDefinitionSchema } from '../validation/tool-definition.js';

// Re-export spec types
export type {
  ArgsSchema,
  E2EProject,
  PlaywrightMcpConfig,
  SpecInfo,
  SpecMetadata,
  TestFilter,
  WebServerConfig,
} from './spec.js';

/**
 * JSON Schema type values supported in tool input schemas
 */
export type JsonSchemaType = (typeof JSON_SCHEMA_TYPES)[number];

/**
 * Tool definition for MCP, derived from Zod schema
 */
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

/**
 * Structured success result from tool execution
 */
export interface ToolSuccessResult extends CallToolResult {
  isError: false;
}

/**
 * Structured failure result from tool execution
 */
export interface ToolFailureResult extends CallToolResult {
  isError: true;
}

/**
 * Discriminated union for tool execution outcomes
 */
export type ToolResult = ToolSuccessResult | ToolFailureResult;

/**
 * Base tool interface following MCP SDK patterns.
 * Returns CallToolResult for SDK compatibility.
 * Use ToolResult to narrow success/failure when isError is set.
 */
export interface Tool<TInput = unknown> {
  getDefinition(): ToolDefinition;
  getInputSchema(): z.ZodObject<z.ZodRawShape>;
  execute(input: TInput): Promise<CallToolResult>;
}

/** Request-scoped async context carrier (structurally compatible with `@agimon-ai/po-contract` `AsyncContextCarrier`). */
export interface AsyncContextCarrier<T> {
  run<R>(value: T, fn: () => R): R;
  current(): T | undefined;
}

/** Factory for request-scoped async context carriers (structurally compatible with `@agimon-ai/po-contract` `PoAsyncContextService`). */
export interface AsyncContextService {
  create<T>(): AsyncContextCarrier<T>;
}

/** Po's global `browse` settings: the launch engine and the fallback when it fails. */
export interface BrowseSettings {
  engine?: 'cloak' | 'chrome-for-testing';
  fallback: boolean;
}

/** Docker runtime used by `mode: "vm"` launches. Unset fields use the bundled image defaults. */
export interface BrowseVmDockerOptions {
  /** `chrome-for-testing` (or `cft`) or `cloakbrowser` (or `cloak`); wins over the launch input. */
  browser?: string;
  image?: string;
  browserBinary?: string;
  platform?: string;
  /** Extension path inside the container. */
  extensionPath?: string;
  /** User data path inside the container. */
  userDataDir?: string;
  shmSize?: string;
  network?: string;
  /** Extra `docker run` arguments, shell-style. */
  runArgs?: string;
}

/**
 * Everything the browser runtime reads from its host. The runtime never reads
 * `process.env` for these; `browseOptionsFromEnv` maps the legacy variables for
 * the command-line entry points.
 */
export interface BrowseOptions {
  /** Select the scoped Effect driver for this runtime's lifetime. Defaults to the legacy driver. */
  effectExecution?: boolean;
  /** A mounted runtime must use the host's process authority. Standalone callers may supply local limits. */
  browserCapacity?:
    | {
        acquire: (signal: AbortSignal) => Promise<(() => void) & { launched?: () => void }>;
        reserve?: (kind: 'context' | 'page') => () => void;
      }
    | { maxProcesses: number; maxPending: number };
  /** Profile storage. Defaults to `~/.browse-tool/profiles`. */
  profilesDirectory?: string;
  /** Named proxy configs. Defaults to `proxy-config` next to the profiles directory. */
  proxyConfigDirectory?: string;
  /** Saved `browser_run_code` snippets. */
  snippetsDirectory?: string;
  /** Repository the browsers belong to (registry scope, telemetry files). Defaults to the nearest workspace from the current directory. */
  workspaceRoot?: string;
  /** Built Chrome extension. Defaults to `dist/extension` in this package. */
  extensionPath?: string;
  /** Origin the Chrome extension connects back to. When unset, extension launches look the daemon up in the port registry. */
  serverOrigin?: string | (() => string);
  /** Read on every launch, so a settings change applies without a restart. Defaults to `{ fallback: false }`. */
  settings?: () => BrowseSettings | Promise<BrowseSettings>;
  /** Values for `${NAME}` references in proxy configs and for telemetry exporter settings. Defaults to `{}`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Async context provider for request-scoped owner, telemetry, and sensitive-input state. */
  asyncContext?: AsyncContextService;
  chrome?: {
    /** Chromium binary for Playwright launches. */
    executablePath?: string;
    /** A local Chrome for Testing binary, skipping the managed download. */
    chromeForTestingPath?: string;
    /** Chrome for Testing version to download. */
    chromeForTestingVersion?: string;
    disableGpu?: boolean;
    autoSelectTabCaptureSourceTitle?: string;
    autoSelectDesktopCaptureSource?: string;
    useFakeUiForMediaStream?: boolean;
  };
  timeouts?: {
    /** How long a launch waits for another launch of the same profile. Defaults to 120000. */
    profileLaunchMs?: number;
    /** Idle browsers close after this long. Defaults to 30 minutes. */
    browserIdleMs?: number;
    /** The daemon exits after this long with no work; 0 disables it. Defaults to 60 minutes. */
    serverIdleMs?: number;
  };
  vm?: {
    /** Server URL a VM extension connects back to. */
    serverUrl?: string;
    /** Extension path used for VM launches. */
    extensionPath?: string;
    docker?: BrowseVmDockerOptions;
  };
  registryClient?: import('@agimon-ai/po-registry-client').RegistryClient;
}

/** Minimal stat shape required by browser tools. */
export interface ToolFileStat {
  readonly size: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Injected filesystem and streaming hash capability for browser tools. */
export interface ToolFileSystem {
  access(path: string): Promise<void>;
  lstat(path: string): Promise<ToolFileStat>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  readdir(path: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  writeFile(path: string, data: string | Uint8Array, encoding?: 'utf-8'): Promise<void>;
  sha256File(path: string): Promise<string>;
}
