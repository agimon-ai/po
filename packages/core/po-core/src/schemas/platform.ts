import type { SetTimer, Wake } from '@agimon-ai/po-agent';
import type { ExecutionEnv } from '@agimon-ai/po-agent/env';
import type {
  PoHostRuntimeService,
  PoHostProcessService,
  PoAsyncContextService,
  PoHostCryptoService,
  PoHostNetworkService,
  PoWorkerThreadsService,
  PoModuleLoaderService,
  PoRuntimeMetricsService,
  PoHostTerminalService,
  PoAttachmentFiles,
  PoGuardedFiles,
  PoIpcWorkerService,
  PoLocalFileReader,
  PoPackageResource,
  PoPrivateDocuments,
  PoVaultKeyFiles,
  PoProcessSpawner,
  PoExtendedProcessSpawner,
  PoSessionDirectoryDriver,
  PoHostTelemetryService,
  PoWorkspaceCacheConfig,
  PoWorkspaceCacheFactory,
} from '@agimon-ai/po-contract';
import type { PoSqliteContractService } from '@agimon-ai/po-contract';
import type { PoDbAdapterService } from '@agimon-ai/po-contract/db';
import type { PoSessionStorageService } from '@agimon-ai/po-persist';
import type { PoProtocolService } from '@agimon-ai/po-transport';
import type { WebSecurityCryptoService } from '@agimon-ai/po-web-security/deviceProof';
import type { AuthResult, ModelsStoreEntry, ModelType } from '@earendil-works/pi-ai';
import type { Path } from 'effect';

// Session storage shapes moved to @agimon-ai/po-persist; forwarded until Release C.
export type {
  PoSessionStorage,
  PoSessionStorageRequest,
  PoSessionStorageService,
  PoStoredSession,
} from '@agimon-ai/po-persist';

export const PO_FS_SERVICE = 'po/fs';
export const PO_CONFINED_WRITE_SERVICE = 'po/confinedWrite';
export const PO_GUARDED_FILES_SERVICE = 'po/guarded-files';
export const PO_PRIVATE_DOCUMENTS_SERVICE = 'po/private-documents';
export const PO_ATTACHMENT_FILES_SERVICE = 'po/attachment-files';
export const PO_SHELL_SERVICE = 'po/shell';
export { PO_FILE_WATCH_SERVICE, PO_SQLITE_SERVICE, PO_WORKSPACE_CACHE_SERVICE } from '@agimon-ai/po-contract';
export { PO_SESSION_STORAGE_SERVICE } from '@agimon-ai/po-persist';
export const PO_ISOLATE_SERVICE = 'po/isolate';
export const PO_REMOTE_ISOLATE_SERVICE = 'po/remote-isolate';
export const PO_NPM_SERVICE = 'po/npm';
export const PO_ELECTRON_SERVICE = 'po/electron';
export const PO_BROWSER_SERVICE = 'po/browser';
export const PO_BROWSER_SESSION_SERVICE = 'po/browser-session';
export const PO_PROVIDER_AUTH_SERVICE = 'po/provider-auth';
export const PO_PAGE_CAPTURE_SERVICE = 'po/page-capture';
export const PO_PACKAGE_RESOURCE_SERVICE = 'po/package-resource';

/** Host-owned npm installation and native module loading, plus validated `node:` built-ins (nothing installed). */
export interface PoNpm {
  import(specifier: string, options: { sessionId: string; signal?: AbortSignal }): Promise<Record<string, unknown>>;
}

/** One page for the Desktop's Electron to render: a loopback `http:` or a `file:` URL. */
export interface PoElectronCaptureRequest {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly fullPage: boolean;
  readonly darkMode: boolean;
  readonly mobile: boolean;
  /** Extra settle time after the story mounted, in milliseconds. */
  readonly waitTime: number;
}

/** Electron capabilities of Po Desktop's main process; bound only while the server runs under Desktop. */
export interface PoElectronService {
  readonly abiVersion: 1;
  /**
   * Renders a story page in a hidden window and returns its PNG as base64. Rejects with
   * `Story failed in the browser: ...` when the page throws, shows Vite's error overlay, or mounts nothing.
   */
  capturePage(request: PoElectronCaptureRequest, signal?: AbortSignal): Promise<{ png: string }>;
  /** Reveals a validated local file in the OS file browser (Finder/Explorer) without opening it. */
  revealFile?(absolutePath: string, signal?: AbortSignal): Promise<void>;
}

/** One self-contained HTML page to render offline at a fixed viewport. */
export interface PoPageCaptureRequest {
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly darkMode: boolean;
}

/**
 * Renders HTML without network or scripts and returns its viewport as a base64 PNG. Bound by a layer
 * that owns a browser (the dev layer's story browser, or Po Desktop's Electron).
 */
export interface PoPageCaptureService {
  readonly abiVersion: 1;
  captureHtml(request: PoPageCaptureRequest, signal?: AbortSignal): Promise<{ png: string }>;
}

/** A page the host rendered: its final URL after the host's checks, and its title. */
export interface PoBrowserPageInfo {
  readonly url: string;
  /** HTTP status of the main document, when the browser saw one. */
  readonly status?: number;
  readonly title: string;
}

export interface PoBrowserScreenshotRequest {
  readonly url: string;
  /** The whole scrollable page, clipped by the host's height cap, instead of the viewport. */
  readonly fullPage?: boolean;
}

/**
 * A remote headless browser for one session, bound only on hosts that offer one (Cloudflare Browser
 * Rendering behind `PO_CLOUD_WEB`). The host owns the outbound policy, page timeout, size caps and quota;
 * each call rejects with a message that names the refusal.
 */
export interface PoBrowserService {
  readonly abiVersion: 1;
  /** The rendered page's visible text, capped by the host. */
  fetchPage(url: string, signal?: AbortSignal): Promise<PoBrowserPageInfo & { text: string; truncated: boolean }>;
  /** The rendered DOM as HTML plus its links, each capped by the host. */
  snapshot(
    url: string,
    signal?: AbortSignal,
  ): Promise<PoBrowserPageInfo & { html: string; links: { text: string; href: string }[]; truncated: boolean }>;
  /** A PNG of the rendered page as base64, refused past the host's byte cap. */
  screenshot(
    request: PoBrowserScreenshotRequest,
    signal?: AbortSignal,
  ): Promise<PoBrowserPageInfo & { data: string; mimeType: 'image/png' }>;
}

/** What an action aims at: a CSS selector, visible text, or an ARIA role with an optional accessible name. */
export type PoBrowserTarget =
  | { readonly selector: string }
  | { readonly text: string }
  | { readonly role: string; readonly name?: string };

/** One open tab of the session's browser. `pageId` is stable for the life of the remote browser. */
export interface PoBrowserTab extends PoBrowserPageInfo {
  readonly pageId: string;
}

export type PoBrowserHandoffState = 'pending' | 'done' | 'failed' | 'timedOut';

/**
 * One persistent remote browser for one session, bound only on hosts that offer one. Tabs and sign-ins
 * survive between calls until the host's idle window closes the browser. The host owns the outbound
 * policy (every navigation, popups included), deadlines, size caps, quota and reconnect after a restart;
 * every call is JSON in, JSON out. `navigate` reports `reconnected: false` once the previous browser was
 * lost, so its tabs and sign-ins are gone.
 */
export interface PoBrowserSessionService {
  readonly abiVersion: 1;
  navigate(
    input: { readonly url: string; readonly pageId?: string; readonly newPage?: boolean },
    signal?: AbortSignal,
  ): Promise<PoBrowserTab & { readonly reconnected?: false; readonly reason?: string }>;
  snapshot(
    input: { readonly pageId?: string },
    signal?: AbortSignal,
  ): Promise<
    PoBrowserTab & {
      readonly text: string;
      readonly aria: string;
      readonly links: readonly { readonly text: string; readonly href: string }[];
      readonly truncated: boolean;
    }
  >;
  click(
    input: { readonly pageId?: string; readonly target: PoBrowserTarget },
    signal?: AbortSignal,
  ): Promise<PoBrowserTab>;
  /** Fills a target under the host's input policy. The originating invocation signal is not a cancellation composite. */
  fill(
    input: { readonly pageId?: string; readonly target: PoBrowserTarget; readonly value: string },
    signal?: AbortSignal,
    operationSignal?: AbortSignal,
  ): Promise<PoBrowserTab>;
  pressKey(input: { readonly pageId?: string; readonly key: string }, signal?: AbortSignal): Promise<PoBrowserTab>;
  screenshot(
    input: { readonly pageId?: string; readonly fullPage?: boolean },
    signal?: AbortSignal,
  ): Promise<PoBrowserTab & { readonly data: string; readonly mimeType: 'image/png' }>;
  listPages(signal?: AbortSignal): Promise<readonly PoBrowserTab[]>;
  closePage(input: { readonly pageId?: string }, signal?: AbortSignal): Promise<void>;
  /** Closes the remote browser and stops metering. Safe to call when nothing is open. */
  close(): Promise<void>;
  /** A short-lived link that lets a person watch and control one tab. A bearer secret: never log it. */
  liveView(
    input: { readonly pageId?: string },
    signal?: AbortSignal,
  ): Promise<{ readonly url: string; readonly expiresAt: string }>;
  /** Asks a person to act on a tab (sign-in, MFA, CAPTCHA) and returns at once; poll `handoffStatus`. */
  handoff(
    input: { readonly instructions: string; readonly pageId?: string; readonly timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<{ readonly handoffId: string; readonly liveViewUrl: string; readonly expiresAt: string }>;
  handoffStatus(
    input: { readonly handoffId: string },
    signal?: AbortSignal,
  ): Promise<{ readonly state: PoBrowserHandoffState; readonly tab?: PoBrowserTab }>;
}

/** The host SQLite opener; one definition shared with `@agimon-ai/po-contract`. */
export type PoSqliteService = PoSqliteContractService;

/** One script run: the source, the globals it may see, and its limits. */
export interface PoIsolateRequest {
  /** Active declaration lookup for hosts that preflight direct calls. Never exposed to the guest. */
  readonly lookupScriptCall?: (
    global: string,
    member: string,
  ) => { readonly name: string; readonly signatures: readonly string[] } | undefined;
  /** Live runners report only the escaping exception, using its original identity across the membrane. */
  readonly onUncaught?: (origin: 'script' | 'host', error: unknown) => void;
  /** TypeScript where the host compiles it (Node), plain JavaScript otherwise (edge). */
  readonly source: string;
  /** Names visible to the script. Live objects on hosts with `liveObjects`, JSON functions otherwise. */
  readonly globals: Readonly<Record<string, unknown>>;
  /** Trusted package namespace initializers, keyed by an admitted global. Edge only.
   * Each expression is `(host) => facade`; host is that namespace's JSON functions.
   */
  readonly guestSources?: Readonly<Record<string, string>>;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  /** Heap cap; only hosts with a separate heap honour it. */
  readonly memoryLimitBytes?: number;
  /** Member names hidden on every live object the script reaches; only hosts with `liveObjects` apply it. */
  readonly deny?: readonly string[];
  /** Problems the script cannot see, such as a throwing callback it passed to a live object. */
  readonly onDiagnostic?: (message: string) => void;
  /**
   * Loads the body behind `await import(specifier)`; `id` names it in errors and caches it per run.
   * Without it, or on hosts that cannot import, `import()` rejects.
   */
  readonly resolveImport?: (
    specifier: string,
  ) => Promise<
    | { readonly kind?: 'script'; readonly id: string; readonly source: string }
    | { readonly kind: 'module'; readonly id: string; readonly exports: Record<string, unknown> }
  >;
}

export type PoIsolateErrorKind = 'timeout' | 'aborted' | 'compile' | 'error';

export type PoIsolateResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: {
        readonly kind: PoIsolateErrorKind;
        readonly name: string;
        readonly message: string;
        /** 1-based line in the submitted source, when known. */
        readonly line?: number;
        readonly stack?: string;
      };
    };

/**
 * Runs model-written code with injected globals. Node binds a main-thread `vm` context that can
 * hold live objects (not a security boundary); the edge binds a QuickJS sandbox limited to JSON.
 */
export interface PoIsolateService {
  readonly abiVersion: 1;
  /** True when globals are passed by reference, so live objects work. */
  readonly liveObjects: boolean;
  run(request: PoIsolateRequest): Promise<PoIsolateResult>;
}

/** An OpenAI- or Anthropic-compatible endpoint added by hand. Holds no secret: its key is a stored credential. */
export interface PoCustomProviderDefinition {
  readonly id: string;
  readonly name: string;
  /** `http:` or `https:`, without userinfo or a query string. */
  readonly baseUrl: string;
  readonly api: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  /**
   * `openai-completions` only: send `tools: []` once the conversation holds tool calls but the turn offers
   * no tools, for proxies such as LiteLLM that reject tool history without a tools list.
   */
  readonly requiresToolsWithToolHistory?: boolean;
  readonly models: readonly {
    readonly id: string;
    readonly name?: string;
    readonly reasoning?: boolean;
    readonly input?: readonly ('text' | 'image')[];
    readonly contextWindow?: number;
    readonly maxTokens?: number;
  }[];
}

/** What the credential owner tells sessions: never a key, token, header or URL secret. */
export interface PoProviderAuthSnapshot {
  /** Changes whenever anything below changes; compare with `!==`, as an owner restart starts afresh. */
  readonly version: number;
  /** Configured providers only; every other provider is unconfigured. */
  readonly providers: readonly {
    readonly id: string;
    readonly type: 'api_key' | 'oauth';
    readonly source?: string;
    readonly subscription: boolean;
  }[];
  /** Models of every type the deployment target can use, after each provider's credential filter. */
  readonly available: readonly { readonly provider: string; readonly id: string; readonly type: ModelType }[];
  /** Dynamic catalogs by provider id, with headers and URL secrets removed. */
  readonly models: Readonly<Record<string, ModelsStoreEntry>>;
  readonly customProviders: readonly PoCustomProviderDefinition[];
  /** The model sessions start on when they ask for none, as `provider/id`; set in Settings → Providers. */
  readonly defaultModel?: string;
  /** The thinking level new sessions start at when they ask for none; set in Settings → Providers. */
  readonly defaultThinking?: string;
}

// Model settings shapes moved to @agimon-ai/po-provider; forwarded until Release C.
export type {
  PoModelSettings,
  PoModelTier,
  PoModelTierSettings,
  PoModelTiers,
  ReadModelSettings,
} from '@agimon-ai/po-provider';
/**
 * Provider credentials held by one owner per deployment target (the org on hosted Po), for hosts
 * whose sessions must never store them. Node leaves it unbound: `auth.json` is the authority there.
 */
export interface PoProviderAuth {
  readonly abiVersion: 1;
  /**
   * Provider-level auth for one request, resolved like local `Models.getAuth` (stored OAuth refreshed,
   * then the stored key) and never persisted by the caller. `version` is the owner's snapshot version.
   */
  resolveAuth(provider: string): Promise<{ readonly version: number; readonly auth?: AuthResult }>;
  /** The full snapshot, or just `{ version }` while `sinceVersion` is still current. */
  snapshot(sinceVersion?: number): Promise<PoProviderAuthSnapshot | { readonly version: number }>;
  refresh(options?: {
    readonly allowNetwork?: boolean;
  }): Promise<{ readonly version: number; readonly errors: Readonly<Record<string, string>> }>;
}

/**
 * Host-bound confined exclusive file writer for checkout roots.
 * Absent on hosts that cannot guarantee canonical-root confinement.
 */
export interface PoConfinedWriteService {
  preflight?(root: string, targets?: readonly string[]): void | Promise<void>;
  write(root: string, relativePath: string, content: string | Uint8Array): Promise<void>;
}

/** Host capabilities one composition root runs on: Node in the CLI, a Durable Object on the edge. */
export interface PoPlatform {
  readonly hostRegistries?: import('../services/hostRegistries/type').HostRegistries;
  readonly abiVersion: 1;
  readonly path?: Path.Path;
  readonly hostRuntime?: PoHostRuntimeService;
  readonly hostProcess?: PoHostProcessService;
  readonly asyncContext?: PoAsyncContextService;
  readonly hostCrypto?: PoHostCryptoService;
  readonly webSecurityCrypto?: WebSecurityCryptoService;
  readonly hostNetwork?: PoHostNetworkService;
  readonly workerThreads?: PoWorkerThreadsService;
  readonly moduleLoader?: PoModuleLoaderService;
  readonly runtimeMetrics?: PoRuntimeMetricsService;
  readonly hostTerminal?: PoHostTerminalService;
  readonly homeDirectory: string;
  /** Host-selected base for session output; absent on older embedding platforms. */
  readonly temporaryDirectory?: string;
  /** Protects session folders under `temporaryDirectory`; Node hosts must bind it, isolated edge hosts omit it. */
  readonly sessionDirectories?: PoSessionDirectoryDriver;
  /** Local-disk reads with descriptor identity, for the Node session file reader; absent without a local disk. */
  readonly localFiles?: PoLocalFileReader;
  /** Descriptor-checked local-disk opens and root-bound saves; absent without a local disk. */
  readonly guardedFiles?: PoGuardedFiles;
  /** Owner-only documents replaced whole, such as the context detail the session API reads; absent without a local disk. */
  readonly privateDocuments?: PoPrivateDocuments;
  /** Owner-only vault key directory and 32-byte key file operations; absent without a local disk. */
  readonly vaultKeyFiles?: PoVaultKeyFiles;
  /** Private composer-upload storage with retention; absent without a local disk. */
  readonly attachmentFiles?: PoAttachmentFiles;
  /** Raw subprocesses for drivers that cap output themselves, such as native grep; absent where none can start. */
  readonly spawnProcess?: PoProcessSpawner;
  /** Extended raw subprocesses (no shell, explicit env); absent where none can start. */
  readonly spawnExtendedProcess?: PoExtendedProcessSpawner;
  /** Scoped module workers with dedicated IPC, absent on hosts without subprocesses. */
  readonly ipcWorkers?: PoIpcWorkerService;
  /** Package-relative resource reader; bound by Node from disk and by edge hosts from `virtual:po-bundle`. */
  readonly packageResource?: PoPackageResource;
  /** Files and shell rooted at `cwd`; pi-durable `FileSystem` and `Shell`. */
  env(cwd: string): ExecutionEnv;
  readonly sqlite: PoSqliteService;
  /**
   * The host's dialect-neutral database opener (`po/db-adapter`). Omit on SQLite hosts: `serve()` derives it from
   * `sqlite`. Hosts with a shared database (Postgres) supply it here.
   */
  readonly dbAdapter?: PoDbAdapterService;
  /** Host-owned namespaces, distinct from the packages admitted at each level. */
  readonly dbMigrationSources?: readonly import('./hostServiceContracts').ServerMigrationSource[];
  readonly sessions: PoSessionStorageService;
  /** Po's wire protocol transport. Core server code serves and holds contracts only through it. */
  readonly protocol?: PoProtocolService;
  /** The host-owned observability pipeline; scopes borrow its tracer and logger and never shut it down. */
  readonly telemetry?: PoHostTelemetryService;
  /** Script runner for code mode; absent on hosts that do not bind one. */
  readonly isolate?: PoIsolateService;
  /** Bounded JSON-only script runner for remote MCP code mode (never Node vm); absent unless bound. */
  readonly remoteIsolate?: PoIsolateService;
  /** Native npm loader; absent on hosts without Node package support. */
  readonly npm?: PoNpm;
  /** Po Desktop's Electron; absent unless the server runs under Desktop. */
  readonly electron?: PoElectronService;
  /** Remote headless browser; absent unless the host offers one and its operator turned it on. */
  readonly browser?: PoBrowserService;
  /** One persistent remote browser per session; absent unless the host offers one and its operator turned it on. */
  readonly browserSession?: PoBrowserSessionService;
  /** Owner-held provider credentials; absent where the session's own runtime holds them (Node). */
  readonly providerAuth?: PoProviderAuth;
  /** Host-bound confined exclusive file writer for checkout roots; absent when unsupported. */
  readonly confinedWrite?: PoConfinedWriteService;
  /** Host wakeup for sleeping tasks, such as a Durable Object alarm; absent where in-process timers serve. */
  readonly agentWake?: PoAgentWakeService;
  /** Opens a disposable workspace-scoped content-addressable cache; absent when unsupported. */
  openWorkspaceCache?(input: {
    readonly workspaceId: string;
    readonly workspaceRoot?: string;
    readonly config?: PoWorkspaceCacheConfig;
  }): Promise<PoWorkspaceCacheFactory>;
}

/**
 * How a host keeps durable agent work moving without in-process timers. `onWake` hears each change of when the
 * Harness next needs a process and gets `resume` to call once that time comes. `setTimer` replaces the default timers,
 * for hosts where a pending timer must not keep the host awake.
 */
export interface PoAgentWakeService {
  onWake(wake: Wake, resume: () => void): void;
  readonly setTimer?: SetTimer;
}
