import { fromSqliteService } from '@agimon-ai/po-contract/db';

import type { HostMediaReleaseStore } from '../schemas/hostMediaRelease';
import {
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_RUNTIME_METRICS_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_ATTACHMENT_FILES_CONTRACT,
  PO_BROWSER_CONTRACT,
  PO_BROWSER_SESSION_CONTRACT,
  PO_CONFINED_WRITE_CONTRACT,
  PO_DB_ADAPTER_CONTRACT,
  PO_DESKTOP_REVOCATION_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_ELECTRON_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_IPC_WORKERS_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_NPM_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_PRIVATE_DOCUMENTS_CONTRACT,
  PO_VAULT_KEY_FILES_CONTRACT,
  PO_PROTOCOL_CONTRACT,
  PO_PROVIDER_AUTH_CONTRACT,
  PO_REMOTE_ISOLATE_CONTRACT,
  PO_SESSION_FILES_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
  PO_SHELL_CONTRACT,
  PO_SQLITE_CONTRACT,
} from '../schemas/hostServiceContracts';
import type { PoComputerUseHostBinding } from '../schemas/hubChannel';
import type { PoApiHandler, PoApiScope } from '../schemas/packageApi';
import type { PoPlatform } from '../schemas/platform';
import { PO_SESSION_DOCS_CONTRACT } from '../schemas/sessionDocs';
import { createDesktopRevocationCoordinator } from '../services/desktopRevocation';
import { createHostMediaReleaseStore, hasHostMediaObligations } from '../services/hostMediaRelease';
import { forceUncertain } from '../services/hostMediaRelease/shared';
import { defaultPackageResource } from '../services/packageResource';
import { createSessionDocRegistry } from '../services/sessionDocs';
import { createFileWatchFactory } from './fileWatchOwner';
import { LIVE_FACTORY_TIMEOUT_MS } from './liveImport';
import { reloadingError } from './reloadErrors';
import { voice } from './serverScopeAccess';
import type { AnyContract } from './serverScopeSupport';

/**
 * The storage services a scope publishes, in publish order. A store an ancestor already bound is inherited, so its
 * entry has no value. A SQLite host's database adapter is derived from its SQLite opener; shared-database hosts bind
 * their own.
 */
export function ownedStores(
  platform: Pick<PoPlatform, 'sqlite' | 'sessions' | 'dbAdapter'>,
  resolve: (contract: AnyContract) => unknown,
): ReadonlyArray<readonly [AnyContract, unknown]> {
  const own = (contract: AnyContract, value: () => unknown) =>
    [contract, resolve(contract) === undefined ? value() : undefined] as const;
  return [
    own(PO_SQLITE_CONTRACT, () => platform.sqlite),
    own(PO_SESSION_STORAGE_CONTRACT, () => platform.sessions),
    own(
      PO_DB_ADAPTER_CONTRACT,
      () => platform.dbAdapter ?? (platform.sqlite === undefined ? undefined : fromSqliteService(platform.sqlite)),
    ),
  ];
}

// Keyed before generation fencing. No package graph, shared resource or child scope owns these capabilities.
const mediaBindings = new WeakMap<object, ReadonlyArray<readonly [AnyContract, unknown]>>();

function hostMediaBindings(owner: object, bridge: PoComputerUseHostBinding | undefined) {
  let bindings = mediaBindings.get(owner);
  if (!bindings) {
    const desktop = createDesktopRevocationCoordinator(bridge);
    bindings = [
      [PO_HOST_MEDIA_RELEASE_CONTRACT, createHostMediaReleaseStore(desktop)],
      [PO_DESKTOP_REVOCATION_CONTRACT, desktop],
    ];
    mediaBindings.set(owner, bindings);
  }
  return bindings;
}

/**
 * Every platform service a served level publishes, in publish order; an undefined value is skipped. The package
 * resource default only fills a gap: a level served without its own reader borrows its ancestor's instead.
 */
export function platformBindings(input: {
  readonly platform: PoPlatform;
  readonly env: ReturnType<PoPlatform['env']>;
  readonly level: PoApiScope;
  readonly mediaReleaseOwner: object | undefined;
  readonly computerUse: PoComputerUseHostBinding | undefined;
  readonly temporaryDirectory: string | undefined;
  readonly resolve: (contract: AnyContract) => unknown;
}): ReadonlyArray<readonly [AnyContract, unknown]> {
  const { platform, env, level, temporaryDirectory, resolve } = input;
  // Share one receiver-safe view across both contracts. Neither exposes the host watch entry point.
  const watchable = typeof env.watch === 'function';
  const files = watchable
    ? new Proxy(
        {
          get id() {
            return env.id;
          },
          get cwd() {
            return env.cwd;
          },
          get artifactFiles() {
            return env.artifactFiles;
          },
          get hostManagedEnvironment() {
            return env.hostManagedEnvironment;
          },
        },
        {
          get(target, key, receiver) {
            if (key === 'watch') return undefined;
            if (key in target) return Reflect.get(target, key, receiver);
            const member = Reflect.get(env, key);
            return typeof member === 'function' ? member.bind(env) : member;
          },
          has: (_, key) => key !== 'watch' && key in env,
          // A derived filesystem (for example profile discovery) may override a read to record it.
          // Keep that override on the derived receiver rather than replacing the host method.
          set: (_, key, value, receiver): boolean =>
            key !== 'watch' && Reflect.set(env, key, value, receiver === files ? env : receiver),
        },
      )
    : env;
  return [
    ...(input.mediaReleaseOwner === undefined ? [] : hostMediaBindings(input.mediaReleaseOwner, input.computerUse)),
    [PO_HOST_RUNTIME_CONTRACT, platform.hostRuntime],
    [PO_HOST_PROCESS_CONTRACT, platform.hostProcess],
    [PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext],
    [PO_HOST_CRYPTO_CONTRACT, platform.hostCrypto],
    [PO_HOST_NETWORK_CONTRACT, platform.hostNetwork],
    [PO_WORKER_THREADS_CONTRACT, platform.workerThreads],
    [PO_MODULE_LOADER_CONTRACT, platform.moduleLoader],
    [PO_RUNTIME_METRICS_CONTRACT, platform.runtimeMetrics],
    [PO_HOST_TERMINAL_CONTRACT, platform.hostTerminal],
    [PO_FS_CONTRACT, files],
    [PO_HOST_REGISTRIES_CONTRACT, platform.hostRegistries],
    [PO_FILE_WATCH_CONTRACT, watchable ? createFileWatchFactory(env) : undefined],
    [PO_CONFINED_WRITE_CONTRACT, platform.confinedWrite],
    [PO_GUARDED_FILES_CONTRACT, platform.guardedFiles],
    [PO_IPC_WORKERS_CONTRACT, platform.ipcWorkers],
    [PO_PRIVATE_DOCUMENTS_CONTRACT, platform.privateDocuments],
    [PO_VAULT_KEY_FILES_CONTRACT, platform.vaultKeyFiles],
    [PO_ATTACHMENT_FILES_CONTRACT, platform.attachmentFiles],
    [PO_SHELL_CONTRACT, files],
    ...ownedStores(platform, resolve),
    [PO_PROTOCOL_CONTRACT, platform.protocol],
    [PO_ISOLATE_CONTRACT, platform.isolate],
    [PO_REMOTE_ISOLATE_CONTRACT, platform.remoteIsolate],
    [PO_NPM_CONTRACT, platform.npm],
    [PO_ELECTRON_CONTRACT, platform.electron],
    [PO_BROWSER_CONTRACT, platform.browser],
    [PO_BROWSER_SESSION_CONTRACT, platform.browserSession],
    [PO_PROVIDER_AUTH_CONTRACT, platform.providerAuth],
    [
      PO_PACKAGE_RESOURCE_CONTRACT,
      platform.packageResource ??
        (resolve(PO_PACKAGE_RESOURCE_CONTRACT) === undefined ? defaultPackageResource : undefined),
    ],
    [PO_SESSION_FILES_CONTRACT, temporaryDirectory === undefined ? undefined : { temporaryDirectory }],
    [PO_SESSION_DOCS_CONTRACT, level === 'session' ? createSessionDocRegistry() : undefined],
  ];
}

/** Per gate. A disconnected legacy client is still activity, not release proof. */
export class GenerationActivityLedger {
  private active = false;
  private legacyIngressClosed = false;
  private aware = false;
  method(method: string, input: unknown) {
    if (method !== 'control' && method !== 'controlV2') return;
    if (input && typeof input === 'object' && 'action' in input && input.action === 'status') return;
    this.onActivity();
  }
  private readonly busy = new Set<() => boolean>();
  private readonly hooks = new Set<NonNullable<PoApiHandler['retire']>>();
  private readonly earlyRetirements = new Set<Promise<void>>();
  private coveredByEarlyRetirement = false;
  constructor(
    private readonly store?: HostMediaReleaseStore,
    private readonly sessionId?: string,
  ) {}

  readonly onActivity = () => {
    if (this.legacyIngressClosed) throw reloadingError(voice);
    this.markActive();
  };
  private markActive() {
    this.active = true;
    this.coveredByEarlyRetirement = false;
  }
  watchBusy(busy: () => boolean) {
    this.busy.add(busy);
    return () => this.busy.delete(busy);
  }
  registerRetire(retire: NonNullable<PoApiHandler['retire']>) {
    this.hooks.add(retire);
    return () => {
      if (!this.hooks.delete(retire) || !this.aware || !this.sessionId) return;
      // Headless shutdown can stop the API activity before scope teardown. Start
      // retirement while the handler is still open, then join it at the usual gate.
      this.coveredByEarlyRetirement = true;
      const pending = this.invokeRetire(retire, Date.now() + LIVE_FACTORY_TIMEOUT_MS);
      this.earlyRetirements.add(pending);
      // Keep failures for the generation's uncertainty check, even if they settle early.
      void pending.then(
        () => this.earlyRetirements.delete(pending),
        () => undefined,
      );
    };
  }
  private async invokeRetire(hook: NonNullable<PoApiHandler['retire']>, deadlineAtMs: number) {
    return hook({ deadlineAtMs, reason: 'retirement' });
  }
  assertReleaseAware(aware: boolean) {
    this.aware = aware;
    if (aware || !this.store) return;
    if (this.sessionId ? this.store.blocked({ sessionId: this.sessionId }) : hasHostMediaObligations(this.store))
      throw new Error('media_release_obligation_barrier');
  }
  private uncertain() {
    const { sessionId, store } = this;
    if (!this.active || !store || (sessionId && store.status(sessionId).length)) return;
    this.active = false;
    forceUncertain(store, sessionId);
  }
  retire(deadlineAtMs: number) {
    // A legacy handler can stay published while its hooks settle. Fence new mutations
    // before sampling activity, without closing the exact release path for capable handlers.
    this.legacyIngressClosed = !!this.store && (!this.aware || !this.hooks.size);
    for (const busy of this.busy) {
      try {
        if (busy()) this.markActive();
      } catch {
        this.markActive();
      }
    }
    if (!this.aware || (!this.hooks.size && !this.coveredByEarlyRetirement)) this.uncertain();
    if (!this.hooks.size && !this.earlyRetirements.size) return;
    const hooks = [...this.hooks];
    this.hooks.clear();
    const pending = Promise.allSettled([
      ...this.earlyRetirements,
      ...hooks.map((hook) => this.invokeRetire(hook, deadlineAtMs)),
    ]).then((results) => {
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
    return { pending, uncertain: () => this.uncertain() };
  }
}
