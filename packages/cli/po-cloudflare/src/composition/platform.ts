import { createSession } from '@agimon-ai/po-agent';
import {
  err,
  ExecutionError,
  type ExecutionEnv,
  type Result,
  type Shell,
  type ShellExecOptions,
  type ShellExecResult,
} from '@agimon-ai/po-agent/env';
import { ArtifactAccessError, createArtifactText } from '@agimon-ai/po-artifact/artifactFiles';
import {
  AsyncContext,
  type AsyncContextCarrier,
  ExecutionEnvFactory,
  FileSystem,
  HostCrypto,
  HostProcess,
  type PoAsyncContextService,
  type PoHostCryptoService,
  HostRuntime,
  Protocol,
  Sqlite,
} from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
// The Durable Object host: files in the object's SQLite, a shell only when the session has a container, one session
// database per object.
import { DbAdapter, DURABLE_OBJECT_SQLITE_DB_CAPABILITIES } from '@agimon-ai/po-contract/db';
import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import {
  makePlatform,
  type PoAgentWakeService,
  type PoBrowserService,
  type PoBrowserSessionService,
  type PoConfinedWriteService,
  type PoPlatform,
  type PoSessionStorageRequest,
  type PoSessionStorageService,
  initializeSessionIdentity,
  SessionIdentityDoc,
} from '@agimon-ai/po-core/platform';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { sqliteDbAdapter } from '@agimon-ai/po-db-sqlite';
import { SessionStorage } from '@agimon-ai/po-persist';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import type { DurableObjectSqliteStorage } from '@agimon-ai/po-persist/sqliteCloudflare';
import type { Workspace } from '@cloudflare/computer';
import { Context as EffectContext, Effect, Layer, Path } from 'effect';
import { Digest } from 'effect/crypto';
import { AsyncLocalStorage } from 'virtual:po-worker-async-context';
import * as workerCrypto from 'virtual:po-worker-crypto';

import { ComputerFileStore, RoutedFileStore, type FileRoute, type WorkspaceRows } from './computerFileStore';
import { DO_HOME, DO_WORKSPACE, DoFileStore, DoFileSystem, type DoFileStorage, type FileStore } from './doFileSystem';
import { DurableObjectDatabase } from './durableObjectDatabase';
import { durableObjectPath } from './durableObjectPath';
import { type EdgeLogBindings, edgeLogLevelLayer, resolveEdgeLogLevel } from './edgeLogger';
import { createSessionIsolate } from './isolate';
import { openCloudRegistries } from './registry';
import { WorkerWebSecurityCryptoLive, workerWebSecurityCrypto } from './workerWebSecurityCrypto';

/** Files in the object's storage; commands go to the session's container, or fail with `shell_unavailable`. */
export class DoExecutionEnv extends DoFileSystem implements ExecutionEnv {
  readonly hostManagedEnvironment = true;
  constructor(
    store: FileStore,
    cwd: string,
    private readonly shell?: Shell,
  ) {
    super(store, cwd);
  }

  authorizeCommand(command: string, cwd: string, source: 'workflow' | 'edge-bash'): boolean {
    return this.shell?.authorizeCommand?.(command, cwd, source) === true;
  }

  async exec(
    command?: string | readonly string[],
    options?: ShellExecOptions,
    context?: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (!this.shell || command === undefined || !context)
      return err(new ExecutionError({ code: 'shell_unavailable', message: 'A Durable Object has no shell' }));
    return this.shell.exec(command, { cwd: this.cwd, ...options }, context);
  }
}

export interface DurableObjectPlatformOptions {
  readonly vfsSync?: import('./vfsSync').VfsSync;
  /** Optional Worker/DO bindings used to resolve PO_LOG_LEVEL / PO_ENVIRONMENT. */
  readonly env?: EdgeLogBindings;
  /** Optional explicit minimum log level override for this activation's Effect runtime. */
  readonly logLevel?: PoLogLevel;
  readonly armRecovery?: () => Promise<void>;
  readonly sessionBlobs?: import('./sessionBlobs').SessionBlobs;
  /** `ctx.storage` of a SQLite-backed Durable Object. */
  readonly storage: DoFileStorage & DurableObjectSqliteStorage;
  /** `ctx.id.toString()`, which names the file namespace. */
  readonly objectId: string;
  /** Read-only files served under `/bundle`, keyed by absolute path. */
  readonly bundle?: Readonly<Record<string, string>>;
  /** The session's remote browser, bound as `po/browser`; absent unless the operator turned it on. */
  readonly browser?: PoBrowserService;
  /** The session's persistent browser, bound as `po/browser-session`; absent unless the operator turned it on. */
  readonly browserSession?: PoBrowserSessionService;
  /** Computer's Workspace files; when present `/workspace` lives there, where the session container mounts it. */
  readonly workspaceFiles?: Workspace['fs'];
  /** Another store for `/workspace`, such as a subagent's view of its parent's files. */
  readonly workspaceRows?: WorkspaceRows;
  /** More folders kept outside the object's table, such as the artifact folders in a bucket. */
  readonly routes?: readonly FileRoute[];
  /** Wakes sleeping agent tasks through the object's alarm instead of a timer that keeps it awake. */
  readonly agentWake?: PoAgentWakeService;
  /** Opens a workspace-scoped content-addressable cache bound to this session's admitted workspace. */
  readonly openWorkspaceCache?: PoPlatform['openWorkspaceCache'];
  /** Files built already with `createDurableObjectFiles`, so the host can also serve them. */
  readonly files?: FileStore;
  /** The session's container shell, bound with the files as `po/shell`; absent leaves `shell_unavailable`. */
  readonly shell?: Shell;
}

/**
 * Names each child session's slot. The slot, never the session id, builds its table prefix: ids may differ only by a
 * hyphen or an underscore, which a SQLite identifier cannot tell apart. Rows are never deleted, so a slot never names
 * two sessions.
 */
export const CHILD_INDEX = 'po_session_children';
const childPrefix = (slot: number) => `pc${String(slot)}_`;

/**
 * One Durable Object holds one primary session in the object's own SQLite tables, unprefixed. A session opened with a
 * parent beside it is a child: its journal lives in tables under its own prefix, found again through `CHILD_INDEX`.
 */
export function sessionReceiptReader(storage: DurableObjectStorage, objectId: string) {
  return createDurableObjectSessions(new DurableObjectDatabase(storage), objectId, storage);
}

function createDurableObjectSessions(
  database: DurableObjectDatabase,
  objectId: string,
  storage: DurableObjectSqliteStorage,
): PoSessionStorageService {
  // Each opened session owns its handle: closing a session fences that handle only, never the shared one.
  const openStorage = (prefix?: string) =>
    SqliteStorage.open(new DurableObjectDatabase(storage), prefix === undefined ? undefined : { prefix });
  const storedIdentity = async (context: Context, prefix?: string) => {
    const session = createSession(await openStorage(prefix));
    try {
      const identity = await session.snapshot(SessionIdentityDoc, context);
      return identity?.id ? identity : undefined;
    } finally {
      await session.close(context);
    }
  };
  // An object that never had a child has no index; reading it must not create one.
  const hasChildIndex = async () =>
    (await database.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", CHILD_INDEX)) !==
    undefined;
  const storedSlot = async (sessionId: string) =>
    (await hasChildIndex())
      ? (await database.get<{ slot: number }>(`SELECT slot FROM ${CHILD_INDEX} WHERE session_id = ?`, sessionId))?.slot
      : undefined;
  const allocateSlot = async (sessionId: string) => {
    await database.exec(
      `CREATE TABLE IF NOT EXISTS ${CHILD_INDEX} (slot INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL UNIQUE)`,
    );
    await database.run(`INSERT OR IGNORE INTO ${CHILD_INDEX} (session_id) VALUES (?)`, sessionId);
    return storedSlot(sessionId);
  };
  /**
   * The prefix of the child a request names, or undefined when it names the primary session. Anything that is not a
   * stored child or a new child with a parent keeps the primary's rule: another id than the primary's is refused.
   */
  const requestedPrefix = async (request: PoSessionStorageRequest, context: Context) => {
    const { sessionId } = request;
    if (sessionId === undefined) return undefined;
    const primary = await storedIdentity(context);
    if (primary === undefined || primary.id === sessionId) return undefined;
    const slot =
      !request.existing && request.parentSessionId !== undefined
        ? await allocateSlot(sessionId)
        : await storedSlot(sessionId);
    return slot === undefined ? undefined : childPrefix(slot);
  };
  return {
    abiVersion: 1,
    async open(request, context) {
      const storage = await openStorage(await requestedPrefix(request, context));
      const session = createSession(storage);
      try {
        const identity = await session.snapshot(SessionIdentityDoc, context);
        const existing = identity !== undefined && identity.id !== '';
        if (request.existing && !existing) throw new Error(`Durable Object session not found: ${request.sessionId}`);
        // An existing identity must match the requested id; initializeSessionIdentity refuses a mismatch.
        const id = request.sessionId ?? (existing ? identity.id : objectId);
        await initializeSessionIdentity(session, { id, existing, parentSessionId: request.parentSessionId }, context);
      } catch (error) {
        await session.close(context);
        throw error;
      }
      // The object is the only writer its storage ever has, so there is no ownership to lose.
      return { storage, assertWritable() {}, release: (releaseContext) => session.close(releaseContext) };
    },
    async openReadOnly(sessionId, context) {
      // ponytail: DO storage has no read-only connection, so readers get the writable database and only read.
      if ((await storedIdentity(context))?.id === sessionId) return openStorage();
      const slot = await storedSlot(sessionId);
      const prefix = slot === undefined ? undefined : childPrefix(slot);
      if (prefix === undefined || (await storedIdentity(context, prefix))?.id !== sessionId)
        throw new Error(`Durable Object session not found: ${sessionId}`);
      return openStorage(prefix);
    },
    async list(context) {
      // ponytail: DO storage keeps no write clock, so each session reports its creation time.
      const stored: { sessionId: string; updatedAt: number }[] = [];
      const primary = await storedIdentity(context);
      if (primary) stored.push({ sessionId: primary.id, updatedAt: primary.createdAt });
      if (!(await hasChildIndex())) return stored;
      for (const { slot } of await database.all<{ slot: number }>(`SELECT slot FROM ${CHILD_INDEX} ORDER BY slot`)) {
        // A slot whose session never got an identity (its first open failed) is not a stored session.
        const child = await storedIdentity(context, childPrefix(slot));
        if (child) stored.push({ sessionId: child.id, updatedAt: child.createdAt });
      }
      return stored;
    },
  };
}

/**
 * The object's files: its table, with `/workspace` in Computer's store or, for a subagent, in its parent's, and any
 * other routed folder in its own store.
 */
export function createDurableObjectFiles(
  options: Pick<
    DurableObjectPlatformOptions,
    | 'storage'
    | 'objectId'
    | 'bundle'
    | 'sessionBlobs'
    | 'vfsSync'
    | 'armRecovery'
    | 'workspaceFiles'
    | 'workspaceRows'
    | 'routes'
  >,
): FileStore {
  const table = new DoFileStore(options.storage, options.objectId, options.bundle, options.sessionBlobs);
  const workspace = options.workspaceFiles
    ? new ComputerFileStore(options.workspaceFiles, options.vfsSync)
    : options.workspaceRows;
  const routes = [...(workspace ? [{ root: DO_WORKSPACE, rows: workspace }] : []), ...(options.routes ?? [])];
  return routes.length > 0 ? new RoutedFileStore(table, routes, options.storage, options.armRecovery) : table;
}

export function createDurableObjectPlatform(
  options: DurableObjectPlatformOptions,
): PoPlatform & Required<Pick<PoPlatform, 'dbAdapter'>> {
  const path = durableObjectPath;
  const files = options.files ?? createDurableObjectFiles(options);
  const database = new DurableObjectDatabase(options.storage);
  const sqlite = {
    abiVersion: 1 as const,
    open: async () => database,
  };
  const confinedWriteUnavailable = 'Confined checkout writes are unavailable for this destination.';
  const assertDurableObjectOwned = (root: string, targets?: readonly string[]): void => {
    const normalizedRoot = path.resolve(root);
    if (!files.isDurableObjectOwned(normalizedRoot)) {
      throw new ArtifactAccessError({
        message: confinedWriteUnavailable,
        status: 503,
      });
    }
    if (targets) {
      for (const target of targets) {
        const resolved = path.resolve(normalizedRoot, target);
        if (!files.isDurableObjectOwned(resolved)) {
          throw new ArtifactAccessError({
            message: confinedWriteUnavailable,
            status: 503,
          });
        }
      }
    }
  };
  const confinedWrite: PoConfinedWriteService = {
    preflight(root, targets) {
      assertDurableObjectOwned(root, targets);
    },
    async write(root, relativePath, content) {
      assertDurableObjectOwned(root, [relativePath]);
      const normalizedRoot = path.resolve(root);
      await createArtifactText(path, normalizedRoot, relativePath, content, new DoFileSystem(files, normalizedRoot), {
        mode: 0o644,
        dirMode: 0o755,
        createRoot: false,
      });
    },
  };
  return {
    abiVersion: 1,
    path,
    homeDirectory: DO_HOME,
    temporaryDirectory: '/tmp',
    env: (cwd) => new DoExecutionEnv(files, cwd, options.shell),
    confinedWrite,
    sqlite,
    asyncContext: workerAsyncContext,
    dbAdapter: sqliteDbAdapter(sqlite, DURABLE_OBJECT_SQLITE_DB_CAPABILITIES),
    sessions: createDurableObjectSessions(database, options.objectId, options.storage),
    protocol: poProtocol,
    isolate: createSessionIsolate(options.objectId),
    ...(options.browser ? { browser: options.browser } : {}),
    ...(options.browserSession ? { browserSession: options.browserSession } : {}),
    ...(options.agentWake ? { agentWake: options.agentWake } : {}),
    ...(options.openWorkspaceCache ? { openWorkspaceCache: options.openWorkspaceCache } : {}),
  };
}

/** Durable Object hooks a `PoPlatform` carries beyond the shared host services; private to this host. */
export class CloudflareCapabilities extends EffectContext.Service<
  CloudflareCapabilities,
  Pick<PoPlatform, 'confinedWrite' | 'isolate' | 'browser' | 'browserSession' | 'agentWake' | 'openWorkspaceCache'> & {
    objectId: string;
  }
>()('po-cloudflare/capabilities') {}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
export const workerHostCrypto: PoHostCryptoService = {
  randomBytes: workerCrypto.randomBytes,
  timingSafeEqual: workerCrypto.timingSafeEqual,
  isP256Spki(der: Uint8Array) {
    try {
      // Named P-256 SPKI with a compressed or uncompressed point.
      if (der.byteLength !== 59 && der.byteLength !== 91) return false;
      const key = workerCrypto.createPublicKey({ key: workerCrypto.Buffer.from(der), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return false;
      const canonical = key.export({ format: 'der', type: 'spki' });
      return canonical.byteLength === der.byteLength && workerCrypto.timingSafeEqual(canonical, der);
    } catch {
      return false;
    }
  },
  sha256Sync: (data) => workerCrypto.createHash('sha256').update(data).digest(),
  hmacSha256Sync: (key, data) => workerCrypto.createHmac('sha256', key).update(data).digest(),
  hkdfSync: (...args) => new Uint8Array(workerCrypto.hkdfSync(...args)),
  cipheriv(operation, key, iv, data, aad) {
    const authTagLength = 16;
    if (operation === 'encrypt') {
      const cipher = workerCrypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength });
      if (aad) cipher.setAAD(aad);
      return joinBytes(cipher.update(data), cipher.final(), cipher.getAuthTag());
    }
    const decipher = workerCrypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength });
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-authTagLength));
    return joinBytes(decipher.update(data.subarray(0, -authTagLength)), decipher.final());
  },
  ecdh(curve, privateKey) {
    const exchange = workerCrypto.createECDH(curve);
    if (privateKey) exchange.setPrivateKey(privateKey);
    else exchange.generateKeys();
    return { publicKey: exchange.getPublicKey(), computeSecret: (peer) => exchange.computeSecret(peer) };
  },
  signSync: (algorithm, data, key, dsaEncoding) => workerCrypto.sign(algorithm, data, { key, dsaEncoding }),
  verifySync: (algorithm, data, key, signature, dsaEncoding) =>
    workerCrypto.verify(algorithm, data, { key, dsaEncoding }, signature),
  generateKeyPairSync(algorithm) {
    const encoding = {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    } as const;
    if (algorithm === 'prime256v1')
      return workerCrypto.generateKeyPairSync('ec', { ...encoding, namedCurve: algorithm });
    return algorithm === 'ed25519'
      ? workerCrypto.generateKeyPairSync('ed25519', encoding)
      : workerCrypto.generateKeyPairSync('x25519', encoding);
  },
};

export { WorkerWebSecurityCryptoLive, workerWebSecurityCrypto };
const workerAsyncContext = {
  bind: <T extends (...args: never[]) => unknown>(fn: T): T => AsyncLocalStorage.bind(fn),
  create<T>(): AsyncContextCarrier<T> {
    const storage = new AsyncLocalStorage<T>();
    return { run: (value, fn) => storage.run(value, fn), current: () => storage.getStore() };
  },
} satisfies PoAsyncContextService;

/**
 * One activation's host services, without a transport: `virtual:po-host-entry` adds it once. Every service wraps
 * the object's own storage, which the object owns, so disposing the runtime closes nothing.
 * OTLP is deliberately not part of this activation layer: eventTelemetry owns and drains it in the dispatch
 * that recorded the event. See EDGE-TELEMETRY.md for the workerd cutover constraint.
 */
export function CloudflarePlatformLive(options: DurableObjectPlatformOptions) {
  const platform = createDurableObjectPlatform(options);
  const {
    sqlite,
    sessions,
    homeDirectory,
    temporaryDirectory,
    confinedWrite,
    isolate,
    browser,
    browserSession,
    agentWake,
  } = platform;
  const opener = options.openWorkspaceCache;
  const capabilities = {
    objectId: options.objectId,
    confinedWrite,
    isolate,
    ...(browser ? { browser } : {}),
    ...(browserSession ? { browserSession } : {}),
    ...(agentWake ? { agentWake } : {}),
    ...(opener ? { openWorkspaceCache: opener } : {}),
  };
  return Layer.mergeAll(
    Path.layer,
    Digest.layerWebCrypto,
    Layer.succeed(HostRuntime)({ kind: 'cloudflare', homeDirectory, temporaryDirectory, environment: {} }),
    Layer.succeed(HostProcess)({ pid: 1, cwd: () => DO_WORKSPACE, platform: 'edge' }),
    Layer.succeed(AsyncContext)(workerAsyncContext),
    Layer.succeed(HostCrypto)(workerHostCrypto),
    WorkerWebSecurityCryptoLive,
    Layer.succeed(Sqlite)(sqlite),
    Layer.succeed(DbAdapter)(platform.dbAdapter),
    Layer.succeed(ExecutionEnvFactory)({ create: (request = {}) => platform.env(request.cwd ?? DO_WORKSPACE) }),
    Layer.succeed(FileSystem)(platform.env(homeDirectory)),
    Layer.succeed(SessionStorage)(sessions),
    Layer.succeed(CloudflareCapabilities)(capabilities),
    edgeLogLevelLayer(options.logLevel ?? resolveEdgeLogLevel(options.env)),
  );
}

/**
 * The activation's `PoPlatform`: the shared services through `makePlatform`, plus the Durable Object hooks. A Worker
 * always serves the protocol, so a composition without transport fails here rather than booting a deaf session.
 */
export const makeCloudflarePlatform = Effect.gen(function* () {
  const platform = yield* makePlatform;
  const path = yield* Path.Path;
  const { objectId, ...capabilities } = yield* CloudflareCapabilities;
  const hostRegistries = yield* Effect.promise(async () =>
    openCloudRegistries(await platform.sqlite.open(objectId, BACKGROUND_CONTEXT), objectId),
  );
  const dbAdapter = yield* DbAdapter;
  const protocol = yield* Protocol;
  const hostCrypto = yield* HostCrypto;
  return { ...platform, ...capabilities, path, dbAdapter, protocol, hostCrypto, hostRegistries } satisfies PoPlatform;
});
