import type { FileSystem, Shell } from '@agimon-ai/po-agent/env';
import {
  PO_HOST_RUNTIME_SERVICE,
  PO_HOST_PROCESS_SERVICE,
  PO_ASYNC_CONTEXT_SERVICE,
  PO_HOST_CRYPTO_SERVICE,
  PO_HOST_NETWORK_SERVICE,
  PO_WORKER_THREADS_SERVICE,
  PO_MODULE_LOADER_SERVICE,
  PO_RUNTIME_METRICS_SERVICE,
  PO_HOST_TERMINAL_SERVICE,
  PO_VAULT_KEY_FILES_SERVICE,
  type PoFileWatchService,
  type PoHostRuntimeService,
  type PoHostProcessService,
  type PoAsyncContextService,
  type PoHostCryptoService,
  type PoHostNetworkService,
  type PoWorkerThreadsService,
  type PoModuleLoaderService,
  type PoRuntimeMetricsService,
  type PoHostTerminalService,
  type PoAttachmentFiles,
  type PoGuardedFiles,
  type PoIpcWorkerService,
  type PoPrivateDocuments,
  type PoVaultKeyFiles,
  type PoWorkspaceCache,
} from '@agimon-ai/po-contract';
import {
  PO_DB_ADAPTER_SERVICE,
  type DbDialectModel,
  DbMigrationContribution,
  type PoDbAdapterService,
} from '@agimon-ai/po-contract/db';
import { PO_PROTOCOL_SERVICE, type PoProtocolService } from '@agimon-ai/po-transport';

import type { DesktopRevocationCoordinator, HostMediaReleaseStore } from './hostMediaRelease';
import { PO_PACKAGE_RESOURCE_CONTRACT } from './hostServices';
import {
  PO_CONFINED_WRITE_SERVICE,
  PO_GUARDED_FILES_SERVICE,
  PO_PRIVATE_DOCUMENTS_SERVICE,
  PO_ATTACHMENT_FILES_SERVICE,
  PO_WORKSPACE_CACHE_SERVICE,
  PO_FILE_WATCH_SERVICE,
  PO_FS_SERVICE,
  PO_ISOLATE_SERVICE,
  PO_REMOTE_ISOLATE_SERVICE,
  PO_SESSION_STORAGE_SERVICE,
  PO_SHELL_SERVICE,
  PO_SQLITE_SERVICE,
  PO_NPM_SERVICE,
  PO_ELECTRON_SERVICE,
  PO_BROWSER_SERVICE,
  PO_BROWSER_SESSION_SERVICE,
  PO_PROVIDER_AUTH_SERVICE,
  PO_PAGE_CAPTURE_SERVICE,
  type PoBrowserService,
  type PoBrowserSessionService,
  type PoConfinedWriteService,
  type PoElectronService,
  type PoIsolateService,
  type PoNpm,
  type PoPageCaptureService,
  type PoProviderAuth,
  type PoSessionStorageService,
  type PoSqliteService,
} from './platform';
import { defineServiceContract } from './serverScope';

/*
 * Host capabilities, each also the Effect key an Effect plugin reads them by (`yield* PO_FS_CONTRACT`).
 * The host binds them at every level, so their scope is the outermost one.
 */

export const PO_HOST_RUNTIME_CONTRACT = defineServiceContract<PoHostRuntimeService>()(PO_HOST_RUNTIME_SERVICE, {
  scope: 'host',
  description: 'Expose the runtime and its admitted host resources.',
});

export const PO_HOST_PROCESS_CONTRACT = defineServiceContract<PoHostProcessService>()(PO_HOST_PROCESS_SERVICE, {
  scope: 'host',
  description: 'Inspect the host process and use supported process controls.',
});

export const PO_ASYNC_CONTEXT_CONTRACT = defineServiceContract<PoAsyncContextService>()(PO_ASYNC_CONTEXT_SERVICE, {
  scope: 'host',
  description: 'Create isolated carriers for asynchronous context propagation.',
});

export const PO_HOST_CRYPTO_CONTRACT = defineServiceContract<PoHostCryptoService>()(PO_HOST_CRYPTO_SERVICE, {
  scope: 'host',
  description: 'Use host cryptography with portable byte inputs and outputs.',
});

export const PO_HOST_NETWORK_CONTRACT = defineServiceContract<PoHostNetworkService>()(PO_HOST_NETWORK_SERVICE, {
  scope: 'host',
  description: 'Use host network transports and address-pinned requests.',
});

export const PO_WORKER_THREADS_CONTRACT = defineServiceContract<PoWorkerThreadsService>()(PO_WORKER_THREADS_SERVICE, {
  scope: 'host',
  description: 'Start trusted worker threads owned by the calling scope.',
});

export const PO_MODULE_LOADER_CONTRACT = defineServiceContract<PoModuleLoaderService>()(PO_MODULE_LOADER_SERVICE, {
  scope: 'host',
  description: 'Resolve and load host-admitted local modules.',
});

export const PO_RUNTIME_METRICS_CONTRACT = defineServiceContract<PoRuntimeMetricsService>()(
  PO_RUNTIME_METRICS_SERVICE,
  {
    scope: 'host',
    description: 'Observe host memory and event loop statistics.',
  },
);

export const PO_HOST_TERMINAL_CONTRACT = defineServiceContract<PoHostTerminalService>()(PO_HOST_TERMINAL_SERVICE, {
  scope: 'host',
  description: 'Read and write the host terminal.',
});

export const PO_HOST_REGISTRIES_CONTRACT = defineServiceContract<
  import('../services/hostRegistries/type').ScopedHostRegistries
>()('po/host-registries', {
  scope: 'host',
  description: 'Manage verified port and process leases owned by the calling scope.',
});
export const PO_FILE_WATCH_CONTRACT = defineServiceContract<PoFileWatchService>()(PO_FILE_WATCH_SERVICE, {
  scope: 'host',
  description: 'Watch filesystem changes through shared host watches with plugin-owned leases.',
});

export const PO_FS_CONTRACT = defineServiceContract<FileSystem>()(PO_FS_SERVICE, {
  scope: 'host',
  description: 'Read and change files through the current host filesystem.',
});

export const PO_CONFINED_WRITE_CONTRACT = defineServiceContract<PoConfinedWriteService>()(PO_CONFINED_WRITE_SERVICE, {
  scope: 'host',
  description: 'Write new files exclusively beneath a canonical checkout root with host-enforced confinement.',
});

export const PO_GUARDED_FILES_CONTRACT = defineServiceContract<PoGuardedFiles>()(PO_GUARDED_FILES_SERVICE, {
  scope: 'host',
  description: 'Open and replace local-disk files with descriptor checks; absent on hosts without a local disk.',
});

export const PO_PRIVATE_DOCUMENTS_CONTRACT = defineServiceContract<PoPrivateDocuments>()(PO_PRIVATE_DOCUMENTS_SERVICE, {
  scope: 'host',
  description: 'Replace, read and remove owner-only documents whole; absent on hosts without a local disk.',
});

export const PO_VAULT_KEY_FILES_CONTRACT = defineServiceContract<PoVaultKeyFiles>()(PO_VAULT_KEY_FILES_SERVICE, {
  scope: 'host',
  description:
    'Prepare owner-only vault key directories and read, create or remove 32-byte key files; absent without a local disk.',
});

export const PO_ATTACHMENT_FILES_CONTRACT = defineServiceContract<PoAttachmentFiles>()(PO_ATTACHMENT_FILES_SERVICE, {
  scope: 'host',
  description:
    'Store composer uploads in owner-only folders swept after retention and read them back contained to their root; absent on hosts without a local disk.',
});

export const PO_WORKSPACE_CACHE_CONTRACT = defineServiceContract<PoWorkspaceCache>()(PO_WORKSPACE_CACHE_SERVICE, {
  scope: 'workspace',
  description:
    'Store and retrieve disposable content-addressable cache entries scoped to the admitted workspace and calling package.',
});

export const PO_IPC_WORKERS_CONTRACT = defineServiceContract<PoIpcWorkerService>()('po/ipc-workers', {
  scope: 'host',
  description: 'Start scoped package workers with explicit environments and JSON IPC on supported hosts.',
});

export const PO_SHELL_CONTRACT = defineServiceContract<Shell>()(PO_SHELL_SERVICE, {
  scope: 'host',
  description: 'Run commands through the current host shell capability.',
});

export const PO_SQLITE_CONTRACT = defineServiceContract<PoSqliteService>()(PO_SQLITE_SERVICE, {
  scope: 'host',
  description: 'Open SQLite databases through the current host implementation.',
});

export interface ServerMigrationSource {
  readonly ownerPackage: string;
  readonly required: boolean;
  readonly contributions: readonly DbMigrationContribution[];
  /** This host's dialect of each admitted model. Absent for a package built in the combined format. */
  readonly models?: Readonly<Record<string, DbDialectModel>>;
}
/** Private to the receiving database generation. Never inherit this grant or expose it by string lookup. */
export const PO_DB_SOURCES_CONTRACT = defineServiceContract<{
  refresh(): Promise<void>;
  follow(apply: (sources: readonly ServerMigrationSource[]) => Promise<void>): () => void;
}>()('po/db-sources', {
  scope: 'host',
  description: 'Refresh and follow migration sources for the receiving database generation.',
});

export const PO_DB_ADAPTER_CONTRACT = defineServiceContract<PoDbAdapterService>()(PO_DB_ADAPTER_SERVICE, {
  scope: 'host',
  description:
    'Open dialect-neutral database connections (SQLite, Postgres) through the host; derived from po/sqlite on SQLite hosts.',
});

/** Typed by `@agimon-ai/po-config`, which owns the service shape. */
/** Canonical key for the session-owned Po configuration service. */
export const PO_CONFIG_SERVICE = 'po/config';

export const PO_HOST_CONFIG_CONTRACT = defineServiceContract<unknown>()(PO_CONFIG_SERVICE, {
  scope: 'host',
  description: 'Read the configuration admitted for this session.',
});

export const PO_SESSION_STORAGE_CONTRACT = defineServiceContract<PoSessionStorageService>()(
  PO_SESSION_STORAGE_SERVICE,
  {
    scope: 'host',
    description: 'Read and persist session data through the host storage.',
  },
);

export const PO_PROTOCOL_CONTRACT = defineServiceContract<PoProtocolService>()(PO_PROTOCOL_SERVICE, {
  scope: 'host',
  description: 'Serve and hold Po protocol contracts without importing the protocol library.',
});

export const PO_ISOLATE_CONTRACT = defineServiceContract<PoIsolateService>()(PO_ISOLATE_SERVICE, {
  scope: 'host',
  description: 'Run scripts in the isolate implementation supplied by the host.',
});

export const PO_REMOTE_ISOLATE_CONTRACT = defineServiceContract<PoIsolateService>()(PO_REMOTE_ISOLATE_SERVICE, {
  scope: 'host',
  description: 'Run bounded JSON-only remote code-mode scripts in a separate-heap isolate supplied by the host.',
});

export { PO_PACKAGE_RESOURCE_CONTRACT };

export const PO_HOST_MEDIA_RELEASE_CONTRACT = defineServiceContract<HostMediaReleaseStore>()('po/host-media-release', {
  scope: 'host',
  description: 'Retain outstanding media release obligations across Voice generations.',
});
export const PO_DESKTOP_REVOCATION_CONTRACT = defineServiceContract<DesktopRevocationCoordinator>()(
  'po/desktop-revocation',
  {
    scope: 'host',
    description: 'Stop and verify a specific Desktop activation through the owning host.',
  },
);

/** Public host capabilities. Their owning scope is the actual host binding, not a new lifetime. */
export const PO_HOST_SERVICE_CONTRACTS = [
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_RUNTIME_METRICS_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_CONFINED_WRITE_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_PRIVATE_DOCUMENTS_CONTRACT,
  PO_VAULT_KEY_FILES_CONTRACT,
  PO_ATTACHMENT_FILES_CONTRACT,
  PO_WORKSPACE_CACHE_CONTRACT,
  PO_IPC_WORKERS_CONTRACT,
  PO_SHELL_CONTRACT,
  PO_SQLITE_CONTRACT,
  PO_DB_ADAPTER_CONTRACT,
  PO_HOST_CONFIG_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
  PO_PROTOCOL_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_REMOTE_ISOLATE_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
] as const;

export const PO_NPM_CONTRACT = defineServiceContract<PoNpm>()(PO_NPM_SERVICE, {
  scope: 'host',
  description: 'Load npm packages and validated node built-ins through the host; absent without Node package support.',
});

export const PO_ELECTRON_CONTRACT = defineServiceContract<PoElectronService>()(PO_ELECTRON_SERVICE, {
  scope: 'host',
  description: 'Render pages through Po Desktop Electron; absent unless the server runs under Desktop.',
});

export const PO_BROWSER_CONTRACT = defineServiceContract<PoBrowserService>()(PO_BROWSER_SERVICE, {
  scope: 'host',
  description: 'Drive the host remote headless browser; absent unless the operator turned it on.',
});

export const PO_BROWSER_SESSION_CONTRACT = defineServiceContract<PoBrowserSessionService>()(
  PO_BROWSER_SESSION_SERVICE,
  {
    scope: 'host',
    description: 'Drive one persistent remote browser per session; absent unless the operator turned it on.',
  },
);

export const PO_PROVIDER_AUTH_CONTRACT = defineServiceContract<PoProviderAuth>()(PO_PROVIDER_AUTH_SERVICE, {
  scope: 'host',
  description: 'Read owner-held provider credentials; absent where the session runtime holds them.',
});

export const PO_PAGE_CAPTURE_CONTRACT = defineServiceContract<PoPageCaptureService>()(PO_PAGE_CAPTURE_SERVICE, {
  scope: 'host',
  description: 'Capture rendered pages through the host page capture service.',
});

export const PO_SESSION_FILES_SERVICE = 'po/session-files';

export interface PoSessionFiles {
  readonly temporaryDirectory: string;
}

export const PO_SESSION_FILES_CONTRACT = defineServiceContract<PoSessionFiles>()(PO_SESSION_FILES_SERVICE, {
  scope: 'session',
  description: 'The host-owned temporary directory of this session.',
});
