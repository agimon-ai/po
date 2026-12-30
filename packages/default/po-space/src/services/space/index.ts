import { ArtifactAccessError, createArtifactText, moveArtifact } from '@agimon-ai/po-artifact/artifactFiles';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import {
  BACKGROUND_CONTEXT,
  PO_CUSTOM_SPACE_CAPABILITIES,
  PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
  PO_PERSONAL_SPACE,
  PO_PERSONAL_SPACE_CAPABILITIES,
  type FileSystem,
  type PoSpaceCaller,
  type PoSpaceCapabilities,
  type PoSpaceDeleteResult,
  type PoSpaceFileStat,
  type PoSpaceFolderStat,
  type PoSpaceInfo,
  type PoSpaceKind,
  type PoSpaceListingResult,
  type PoSpaceLocation,
  type PoSpaceMoved,
  type PoSpaceMutationCoordinator,
  type PoSpacePartitionKey,
  type PoSpacePartitionLocation,
  type PoSpacePartitionTarget,
  type PoSpacePersonalPartitionPolicy,
  type PoSpaceProvider,
  type PoSpaceRestoreResult,
  type PoSpaceService,
  type PoSpaceSessionEligibility,
  type PoSpaceSessionTarget,
  type PoSpaceTrashEntry,
  type PoSpaceWriteOptions,
  type PoSpaceWriteResult,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  createTransactionRegistry,
  type DiCellFactory,
  type TransactionRegistryState,
} from '@agimon-ai/po-core/serverTransaction';
import { Cause, Context, Effect, Exit, Logger, type Path, References, Semaphore } from 'effect';

import { SpaceIoError } from '../../dataTypes/spaceErrors';
import { SpaceWriteError } from '../../dataTypes/spaceWriteErrors';

const SPACE_ID = /^[a-z][a-z0-9-]{0,39}$/u;
const ENTRY_ID = /^[a-zA-Z0-9_-]{4,80}$/u;
const IN_FLIGHT_COPY = /^\..+\.tmp$/u;
interface SpaceUpload {
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
}

/** Enforce the actual byte limit and conditions atomically at publication. */
interface SpaceStreamFileSystem extends FileSystem {
  writeSpaceStream?(
    target: string,
    body: ReadableStream<Uint8Array>,
    options: {
      contentLength?: number;
      maxBytes: number;
      createOnly: boolean;
      expectedSha256?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ size: number; modifiedAt: number; sha256: string }>;
}

export interface StreamingSpaceService extends PoSpaceService {
  findSpaceFile?(caller: PoSpaceCaller, raw: string, signal: AbortSignal): Promise<ReturnType<typeof matchSpaceFile>>;
  writeStream?(
    caller: PoSpaceCaller,
    id: string,
    filePath: string,
    content: SpaceUpload,
    options: PoSpaceWriteOptions | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceWriteResult>;
}

function relativeUnder(path: Path.Path, root: string, raw: string) {
  const relative = path.relative(root, raw);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    return undefined;
  return relative.split(path.sep).join('/');
}

export function matchSpaceFile(path: Path.Path, spaceId: string, root: string, raw: string) {
  const relative = relativeUnder(path, root, raw);
  if (!relative) return undefined;
  try {
    return { spaceId, root, id: validateRelativePath(relative) };
  } catch {
    return undefined;
  }
}

export const MAX_SPACE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LABEL_LENGTH = 80;

interface CustomSpaceRecord {
  id: string;
  label: string;
  createdAt: number;
  incarnation?: string;
}

interface CustomSpacesManifest {
  spaces: CustomSpaceRecord[];
}

interface ResolvedSpaceEntry {
  info: PoSpaceInfo;
  location: PoSpaceLocation;
  coordinatorKey: string;
}

/** Where people other than the host's owner keep their Personal space, one hashed folder each. */
export function spaceUsersRoot(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory?: string,
): string {
  const home = environment.HOME ?? homeDirectory;
  if (!home) throw new Error('Home directory is required to locate space users.');
  return path.join(piAgentDirectory(environment, home, path), 'po-space', 'users');
}

function checked(path: Path.Path, location: PoSpaceLocation | undefined): PoSpaceLocation | undefined {
  if (location && (location.root.includes('\0') || !path.isAbsolute(location.root)))
    throw new Error('A space folder must be an absolute path.');
  return location;
}

/** A person's folder name: their issuer and subject hashed, so neither appears in a path. */
export async function spacePersonKey(principal: { issuer: string; subject: string }): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([principal.issuer, principal.subject])),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Deterministic, opaque folder key for a private personal-in-space partition. */
export async function spacePartitionKey(key: PoSpacePartitionKey): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      JSON.stringify([
        key.providerIdentity,
        key.parentSpaceId,
        key.parentIncarnation,
        key.issuer,
        key.subject,
        key.org ?? '',
        key.localTenancy ?? '',
      ]),
    ),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function normalizeLabel(raw: string): string {
  const label = raw.trim();
  if (!label || label.length > MAX_LABEL_LENGTH || /[\0\r\n]/u.test(label))
    throw new ArtifactAccessError({
      message: 'Space name must be 1 to 80 characters without control characters.',
      status: 400,
    });
  return label;
}

function slugifyLabel(label: string): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 28);
  const prefix = base && /^[a-z]/u.test(base) ? base : `space-${base || 'custom'}`;
  return prefix.slice(0, 32);
}

export function validateRelativePath(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || raw.includes('\\'))
    throw new ArtifactAccessError({ message: 'Invalid path.', status: 400 });
  if (raw.startsWith('/'))
    throw new ArtifactAccessError({ message: 'Path must be relative to the space.', status: 400 });
  const segments = raw.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..')
      throw new ArtifactAccessError({ message: 'Path must not contain empty or traversal segments.', status: 400 });
  }
  if (segments[0] === 'workflow')
    throw new ArtifactAccessError({ message: 'Workflow records are private.', status: 403 });
  return segments.join('/');
}

function normalizeProviderCapabilities(provider: PoSpaceProvider, location: PoSpaceLocation): PoSpaceCapabilities {
  return {
    ...PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
    ...provider.capabilities,
    ...location.capabilities,
    renameSpace: false,
    deleteSpace: false,
  };
}

function requireFs(fs: FileSystem | undefined): FileSystem {
  if (!fs) throw new ArtifactAccessError({ message: 'Space storage is unavailable on this host.', status: 503 });
  return fs;
}

type SpaceOperationError = SpaceIoError | ArtifactAccessError;

const io = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new SpaceIoError({ cause }),
  });

/** `io` wraps what storage threw, so the conflict status sits on the cause. */
function isConflict(error: SpaceOperationError): boolean {
  const thrown: unknown = error instanceof SpaceIoError ? error.cause : error;
  return thrown instanceof Error && 'status' in thrown && thrown.status === 409;
}

function createInProcessCoordinator(
  run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>,
): PoSpaceMutationCoordinator {
  const queues = new Map<string, { mutex: Semaphore.Semaphore; users: number }>();
  return {
    async run<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      const queue = queues.get(key) ?? { mutex: Semaphore.makeUnsafe(1), users: 0 };
      queues.set(key, queue);
      queue.users++;
      try {
        // Never release a permit before an admitted mutation has settled.
        return await run(
          queue.mutex.withPermits(1)(
            Effect.uninterruptible(
              io(() => {
                signal?.throwIfAborted();
                return task();
              }),
            ),
          ),
        );
      } finally {
        if (--queue.users === 0) queues.delete(key);
      }
    },
  };
}

function randomEntryId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function splitRestoredName(relativePath: string, suffixNumber: number): string {
  const start = relativePath.lastIndexOf('/') + 1;
  const base = relativePath.slice(start);
  const dot = base.lastIndexOf('.');
  const suffix = suffixNumber === 1 ? ' (restored)' : ` (restored ${suffixNumber})`;
  const renamed = dot > 0 ? `${base.slice(0, dot)}${suffix}${base.slice(dot)}` : `${base}${suffix}`;
  return relativePath.slice(0, start) + renamed;
}

function copyTree(
  path: Path.Path,
  fs: FileSystem,
  fromRoot: string,
  toRoot: string,
  signal: AbortSignal,
): Effect.Effect<{ itemCount: number; size: number }, SpaceOperationError> {
  return Effect.gen(function* () {
    signal.throwIfAborted();
    const info = yield* io(() => fs.fileInfo(fromRoot, BACKGROUND_CONTEXT));
    if (!info.ok)
      return yield* Effect.fail(new ArtifactAccessError({ message: 'The source item no longer exists.', status: 404 }));
    if (info.value.kind === 'file') {
      const read = yield* io(() => fs.readBinaryFile(fromRoot, BACKGROUND_CONTEXT));
      if (!read.ok)
        return yield* Effect.fail(
          new ArtifactAccessError({ message: `Could not read file: ${read.error.message}`, status: 503 }),
        );
      const parent = path.dirname(toRoot);
      const made = yield* io(() => fs.createDir(parent, { recursive: true }, BACKGROUND_CONTEXT));
      if (!made.ok)
        return yield* Effect.fail(
          new ArtifactAccessError({ message: `Could not prepare destination: ${made.error.message}`, status: 503 }),
        );
      const wrote = yield* io(() => fs.writeFile(toRoot, read.value, BACKGROUND_CONTEXT));
      if (!wrote.ok)
        return yield* Effect.fail(
          new ArtifactAccessError({ message: `Could not write destination: ${wrote.error.message}`, status: 503 }),
        );
      return { itemCount: 1, size: read.value.byteLength };
    }
    const made = yield* io(() => fs.createDir(toRoot, { recursive: true }, BACKGROUND_CONTEXT));
    if (!made.ok)
      return yield* Effect.fail(
        new ArtifactAccessError({ message: `Could not create folder: ${made.error.message}`, status: 503 }),
      );
    const children = yield* io(() => fs.listDir(fromRoot, BACKGROUND_CONTEXT));
    if (!children.ok) {
      if (children.error.code === 'not_found') return { itemCount: 0, size: 0 };
      return yield* Effect.fail(
        new ArtifactAccessError({ message: `Could not list folder: ${children.error.message}`, status: 503 }),
      );
    }
    let itemCount = 0;
    let size = 0;
    for (const child of children.value) {
      const res = yield* copyTree(path, fs, child.path, path.join(toRoot, child.name), signal);
      itemCount += res.itemCount;
      size += res.size;
    }
    return { itemCount, size };
  });
}

const listTree = Effect.fnUntraced(function* (path: Path.Path, fs: FileSystem, root: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const items: PoSpaceFileStat[] = [];
  const folders: PoSpaceFolderStat[] = [];
  // One frontier at a time keeps the limit global across nested directories.
  let pending = [root];
  const visit = Effect.fnUntraced(function* (directory: string) {
    signal.throwIfAborted();
    const entries = yield* io(() => fs.listDir(directory, BACKGROUND_CONTEXT));
    signal.throwIfAborted();
    if (!entries.ok) {
      if (entries.error.code === 'not_found') return;
      return yield* Effect.fail(
        new ArtifactAccessError({ message: 'Could not list space: ' + entries.error.message, status: 503 }),
      );
    }
    for (const entry of entries.value) {
      const relativePath = path.relative(root, entry.path).split(path.sep).join('/');
      if (relativePath.split('/')[0] === 'workflow') continue;
      if (entry.kind === 'directory') {
        folders.push({ path: relativePath, name: entry.name, modifiedAt: entry.mtimeMs });
        pending.push(entry.path);
      } else if (!IN_FLIGHT_COPY.test(entry.name)) {
        items.push({ path: relativePath, name: entry.name, size: entry.size, modifiedAt: entry.mtimeMs });
      }
    }
  });
  while (pending.length) {
    const frontier = pending;
    pending = [];
    yield* Effect.forEach(frontier, visit, { concurrency: 8, discard: true });
  }
  items.sort((a, b) => b.modifiedAt - a.modifiedAt || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  folders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digestLines = [
    ...folders.map((f) => `d:${f.path}`),
    ...items.map((i) => `f:${i.path}:${i.size}:${i.modifiedAt}`),
  ].sort();
  const inventoryDigest = yield* io(() => sha256Hex(new TextEncoder().encode(digestLines.join('\n'))));
  return { items, folders, inventoryDigest };
});

/**
 * Personal is always offered; custom spaces and providers add the rest and decide who may use them.
 * The host's owner (a caller without a principal, or the person `setOwner` names) keeps `personal`;
 * every other person gets a folder of their own under `usersRoot`, the same one in every org they work in.
 */
export function createSpaceService(
  {
    path,
    personal,
    usersRoot,
    personalPartitions,
  }: {
    path: Path.Path;
    personal: PoSpaceLocation;
    usersRoot: string;
    personalPartitions?: PoSpacePersonalPartitionPolicy;
  },
  fs?: SpaceStreamFileSystem | (() => SpaceStreamFileSystem | undefined),
  coordinator?: PoSpaceMutationCoordinator | (() => PoSpaceMutationCoordinator | undefined),
  invocation: PoInvocation['Service'] = {
    runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')),
  },
  factory?: DiCellFactory,
): StreamingSpaceService {
  const run = async <A, E>(program: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> => {
    const exit = await invocation.runExit(program, { signal });
    if (Exit.isSuccess(exit)) return exit.value;
    signal?.throwIfAborted();
    const error = Cause.squash(exit.cause);
    if (error instanceof SpaceIoError) {
      throw error.cause instanceof Error ? error.cause : new Error(String(error.cause), { cause: error.cause });
    }
    throw error instanceof Error ? error : new Error('Space operation failed.', { cause: error });
  };
  const fallback = createInProcessCoordinator(run);
  const lock: PoSpaceMutationCoordinator =
    typeof coordinator === 'function'
      ? { run: (key, task, signal) => (coordinator() ?? fallback).run(key, task, signal) }
      : (coordinator ?? fallback);
  return createTransactionRegistry<SpaceRegistry, StreamingSpaceService>(
    factory,
    { providers: new Map(), owner: undefined },
    (state) =>
      spaceView(
        path,
        state,
        personal,
        usersRoot,
        personalPartitions,
        () => (typeof fs === 'function' ? fs() : fs),
        lock,
        run,
      ),
  );
}

interface SpaceRegistry {
  readonly owner: { readonly read: Parameters<PoSpaceService['setOwner']>[0] } | undefined;
  readonly providers: ReadonlyMap<string, { readonly provider: PoSpaceProvider }>;
}

function spaceView(
  path: Path.Path,
  state: TransactionRegistryState<SpaceRegistry>,
  personal: PoSpaceLocation,
  usersRoot: string,
  personalPartitions: PoSpacePersonalPartitionPolicy | undefined,
  readFs: () => SpaceStreamFileSystem | undefined,
  lock: PoSpaceMutationCoordinator,
  run: <A, E>(program: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>,
): StreamingSpaceService {
  const isHostOwner = (caller: PoSpaceCaller): boolean => {
    const named = state.read().owner?.read();
    return (
      !caller.principal ||
      (named !== undefined && caller.principal.issuer === named.issuer && caller.principal.subject === named.subject)
    );
  };

  const callerBucket = (caller: PoSpaceCaller) =>
    isHostOwner(caller) ? Effect.succeed('owner') : io(() => spacePersonKey(caller.principal!));
  const callerMetaRoot = (caller: PoSpaceCaller) =>
    Effect.map(callerBucket(caller), (bucket) => path.join(usersRoot, '.meta', bucket));
  const customManifestPath = (caller: PoSpaceCaller) =>
    Effect.map(callerMetaRoot(caller), (root) => path.join(root, 'spaces.json'));
  const customSpaceRoot = (caller: PoSpaceCaller, id: string) =>
    Effect.map(callerMetaRoot(caller), (root) => path.join(root, 'custom', id));
  const trashRoot = (caller: PoSpaceCaller) => Effect.map(callerMetaRoot(caller), (root) => path.join(root, 'trash'));
  const readCustomManifest = Effect.fnUntraced(function* (
    caller: PoSpaceCaller,
  ): Effect.fn.Return<CustomSpacesManifest, SpaceOperationError> {
    const files = requireFs(readFs());
    const manifestFile = yield* customManifestPath(caller);
    const read = yield* io(() => files.readTextFile(manifestFile, BACKGROUND_CONTEXT));
    if (!read.ok) {
      if (read.error.code === 'not_found') return { spaces: [] };
      return yield* Effect.fail(new ArtifactAccessError({ message: 'Could not read space metadata.', status: 503 }));
    }
    let parsed: Partial<CustomSpacesManifest> | null;
    try {
      parsed = JSON.parse(read.value);
    } catch {
      return yield* Effect.fail(new ArtifactAccessError({ message: 'Invalid space metadata.', status: 503 }));
    }
    if (
      !Array.isArray(parsed?.spaces) ||
      !parsed.spaces.every(
        (s) =>
          typeof s?.id === 'string' &&
          SPACE_ID.test(s.id) &&
          typeof s.label === 'string' &&
          Number.isFinite(s.createdAt) &&
          (s.incarnation === undefined || (typeof s.incarnation === 'string' && s.incarnation.length > 0)),
      )
    ) {
      return yield* Effect.fail(new ArtifactAccessError({ message: 'Invalid space metadata.', status: 503 }));
    }
    return { spaces: parsed.spaces };
  });

  const writeCustomManifest = Effect.fnUntraced(function* (
    caller: PoSpaceCaller,
    manifest: CustomSpacesManifest,
  ): Effect.fn.Return<void, SpaceOperationError> {
    const files = requireFs(readFs());
    const manifestFile = yield* customManifestPath(caller);
    const made = yield* io(() => files.createDir(path.dirname(manifestFile), { recursive: true }, BACKGROUND_CONTEXT));
    if (!made.ok)
      throw new ArtifactAccessError({
        message: `Could not prepare space metadata: ${made.error.message}`,
        status: 503,
      });
    const wrote = yield* io(() => files.writeFile(manifestFile, JSON.stringify(manifest, null, 2), BACKGROUND_CONTEXT));
    if (!wrote.ok)
      throw new ArtifactAccessError({ message: `Could not save space metadata: ${wrote.error.message}`, status: 503 });
  });

  const resolvePersonal = Effect.fnUntraced(function* (
    caller: PoSpaceCaller,
  ): Effect.fn.Return<PoSpaceLocation, SpaceOperationError> {
    if (isHostOwner(caller)) return personal;
    const key = yield* io(() => spacePersonKey(caller.principal!));
    return {
      root: path.join(usersRoot, key),
      coordinatorKey: personal.coordinatorKey ? `${personal.coordinatorKey}:user:${key}` : undefined,
    };
  });

  const resolveProvider = (provider: PoSpaceProvider, caller: PoSpaceCaller, signal: AbortSignal) =>
    io(async () => checked(path, await provider.resolve(caller, signal)));

  const availableProvider = (provider: PoSpaceProvider, caller: PoSpaceCaller, signal: AbortSignal) =>
    run(
      Effect.orElseSucceed(resolveProvider(provider, caller, signal), () => undefined),
      signal,
    );

  const resolveWithMeta = Effect.fnUntraced(function* (
    caller: PoSpaceCaller,
    id: string,
    signal: AbortSignal,
  ): Effect.fn.Return<ResolvedSpaceEntry | undefined, SpaceOperationError> {
    signal.throwIfAborted();
    if (id === PO_PERSONAL_SPACE) {
      const location = yield* resolvePersonal(caller);
      return {
        info: {
          id: PO_PERSONAL_SPACE,
          label: 'Personal',
          kind: 'personal',
          capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
        },
        location,
        coordinatorKey: location.coordinatorKey ?? location.root,
      };
    }
    const provider = state.read().providers.get(id)?.provider;
    if (provider) {
      const location = yield* resolveProvider(provider, caller, signal);
      if (!location) return undefined;
      const capabilities = normalizeProviderCapabilities(provider, location);
      return {
        info: { id: provider.id, label: location.label ?? provider.label, kind: 'provider', capabilities },
        location,
        coordinatorKey: location.coordinatorKey ?? location.root,
      };
    }
    if (!readFs()) return undefined;
    const manifest = yield* readCustomManifest(caller);
    const custom = manifest.spaces.find((s) => s.id === id);
    if (!custom) return undefined;
    const bucket = yield* callerBucket(caller);
    const root = path.join(usersRoot, '.meta', bucket, 'custom', custom.id);
    const coordinatorKey = personal.coordinatorKey ? `${personal.coordinatorKey}:custom:${bucket}:${custom.id}` : root;
    const hostIdentity = personalPartitions?.hostIdentity?.trim();
    return {
      info: { id: custom.id, label: custom.label, kind: 'custom', capabilities: PO_CUSTOM_SPACE_CAPABILITIES },
      location: {
        root,
        kind: 'custom',
        label: custom.label,
        capabilities: PO_CUSTOM_SPACE_CAPABILITIES,
        coordinatorKey,
        ...(custom.incarnation ? { incarnation: custom.incarnation } : {}),
        ...(hostIdentity ? { providerIdentity: `host:${hostIdentity}:custom:${bucket}` } : {}),
        supportsPersonalPartition: Boolean(custom.incarnation && hostIdentity),
      },
      coordinatorKey,
    };
  });

  const resolve = async (
    caller: PoSpaceCaller,
    id: string,
    signal: AbortSignal,
  ): Promise<PoSpaceLocation | undefined> => {
    const resolved = await run(resolveWithMeta(caller, id, signal), signal);
    return resolved?.location;
  };

  const samePerson = (a: PoSpaceCaller | undefined, b: PoSpaceCaller | undefined): boolean => {
    const aOwner = a === undefined || isHostOwner(a);
    const bOwner = b === undefined || isHostOwner(b);
    if (aOwner && bOwner) return true;
    if (aOwner !== bOwner) return false;
    return a?.principal?.issuer === b?.principal?.issuer && a?.principal?.subject === b?.principal?.subject;
  };

  const runWithLocks = async <T>(keys: string[], task: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    const unique = [...new Set(keys)].sort();
    const runAt = (index: number): Promise<T> => {
      if (index >= unique.length) return task();
      return lock.run(unique[index]!, () => runAt(index + 1), signal);
    };
    return runAt(0);
  };

  // Coordinator callbacks are Promise ports, but each admitted mutation is one Effect.
  const mutation =
    <A, E>(program: Effect.Effect<A, E>) =>
    () =>
      run(Effect.uninterruptible(program));
  const persistFile = async (
    caller: PoSpaceCaller,
    id: string,
    filePath: string,
    content: Uint8Array | SpaceUpload,
    options: PoSpaceWriteOptions | undefined,
    signal: AbortSignal,
  ) => {
    const rel = validateRelativePath(filePath);
    if (('body' in content ? (content.contentLength ?? 0) : content.byteLength) > MAX_SPACE_FILE_BYTES)
      throw new ArtifactAccessError({ message: 'File exceeds the 32 MiB Space limit.', status: 413 });
    const resolved = await run(resolveWithMeta(caller, id, signal), signal);
    if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
    if (!resolved.info.capabilities.writeFiles) throw new SpaceWriteError({ reason: 'read-only' });
    const files = requireFs(readFs());
    return lock.run(
      resolved.coordinatorKey,
      mutation(
        Effect.gen(function* () {
          const target = path.join(resolved.location.root, rel);
          if ('body' in content) {
            const currentFs = readFs();
            const write = currentFs?.writeSpaceStream?.bind(currentFs);
            if (!write)
              return yield* Effect.fail(new ArtifactAccessError({ message: 'Streaming is unavailable.', status: 503 }));
            const result = yield* io(() =>
              write(target, content.body, {
                contentLength: content.contentLength,
                maxBytes: MAX_SPACE_FILE_BYTES,
                createOnly: options?.createOnly ?? false,
                expectedSha256: options?.expectedSha256,
                signal,
              }),
            ).pipe(
              Effect.mapError((error) =>
                options?.createOnly && isConflict(error)
                  ? new SpaceWriteError({ reason: 'exists', filePath: rel })
                  : error,
              ),
            );
            return { path: rel, ...result, etag: `"${result.sha256}"` };
          }
          if (options?.createOnly) {
            yield* io(() => createArtifactText(path, resolved.location.root, rel, content, files)).pipe(
              Effect.mapError((error) =>
                isConflict(error) ? new SpaceWriteError({ reason: 'exists', filePath: rel }) : error,
              ),
            );
          } else {
            if (options?.expectedSha256) {
              const info = yield* io(() => files.fileInfo(target, BACKGROUND_CONTEXT));
              if (!info.ok || info.value.kind !== 'file')
                return yield* Effect.fail(
                  new ArtifactAccessError({ message: 'The file no longer exists in this space.', status: 404 }),
                );
              const current = yield* io(() => files.readBinaryFile(target, BACKGROUND_CONTEXT));
              if (!current.ok)
                return yield* Effect.fail(
                  new ArtifactAccessError({ message: 'The file no longer exists in this space.', status: 404 }),
                );
              if ((yield* io(() => sha256Hex(current.value))) !== options.expectedSha256)
                return yield* Effect.fail(
                  new ArtifactAccessError({ message: 'The file changed in Space since you opened it.', status: 409 }),
                );
            }
            const made = yield* io(() =>
              files.createDir(path.dirname(target), { recursive: true }, BACKGROUND_CONTEXT),
            );
            if (!made.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `Could not prepare folder: ${made.error.message}`, status: 503 }),
              );
            const wrote = yield* io(() => files.writeFile(target, content, BACKGROUND_CONTEXT));
            if (!wrote.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `Could not write file: ${wrote.error.message}`, status: 503 }),
              );
          }
          const sha256 = yield* io(() => sha256Hex(content));
          const updated = yield* io(() => files.fileInfo(target, BACKGROUND_CONTEXT));
          return {
            path: rel,
            size: content.byteLength,
            modifiedAt: updated.ok ? updated.value.mtimeMs : Date.now(),
            sha256,
            etag: `"${sha256}"`,
          };
        }),
      ),
      signal,
    );
  };
  const createFile: PoSpaceService['createFile'] = (caller, id, filePath, content, signal) =>
    persistFile(
      caller,
      id,
      filePath,
      typeof content === 'string' ? new TextEncoder().encode(content) : content,
      { createOnly: true },
      signal,
    );

  const resolvePartitionLocation = async (
    caller: PoSpaceCaller,
    target: PoSpacePartitionTarget,
    signal: AbortSignal,
  ): Promise<PoSpacePartitionLocation | undefined> => {
    signal.throwIfAborted();
    if (!personalPartitions?.enabled) return undefined;
    if (target.kind !== 'personal-in-space') return undefined;
    if (!SPACE_ID.test(target.parentSpaceId) || target.parentSpaceId === PO_PERSONAL_SPACE) return undefined;
    const issuer = caller.principal?.issuer?.trim();
    const subject = caller.principal?.subject?.trim();
    if (!issuer || !subject) return undefined;
    const parent = await run(resolveWithMeta(caller, target.parentSpaceId, signal), signal);
    if (!parent) return undefined;
    if (parent.location.supportsPersonalPartition !== true) return undefined;
    const parentIncarnation = parent.location.incarnation?.trim();
    const providerIdentity = parent.location.providerIdentity?.trim();
    if (!parentIncarnation || !providerIdentity) return undefined;
    const org = caller.org?.trim() || undefined;
    const localTenancy = org ? undefined : personalPartitions.localTenancy?.trim() || 'local';
    const partitionId = await spacePartitionKey({
      providerIdentity,
      parentSpaceId: target.parentSpaceId,
      parentIncarnation,
      issuer,
      subject,
      ...(org ? { org } : {}),
      ...(localTenancy ? { localTenancy } : {}),
    });
    // Physically isolated from parent space roots, root Personal Space, and custom metadata trees.
    const root = path.join(usersRoot, '.partitions', partitionId);
    const coordinatorKey = personal.coordinatorKey ? `${personal.coordinatorKey}:partition:${partitionId}` : root;
    return {
      root,
      parentSpaceId: target.parentSpaceId,
      parentIncarnation,
      providerIdentity,
      partitionId,
      key: `partition:${partitionId}`,
      coordinatorKey,
      capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
    };
  };

  const checkPinnedPartitionEligibility = async (
    requester: PoSpaceCaller,
    target: PoSpacePartitionTarget,
    filePath: string,
    sessionTarget: PoSpaceSessionTarget,
    pinnedPartition: PoSpacePartitionLocation,
    signal: AbortSignal,
  ): Promise<PoSpaceSessionEligibility> => {
    signal.throwIfAborted();
    validateRelativePath(filePath);
    if (!personalPartitions?.enabled) {
      return { eligible: false, ineligibleReason: 'Personal-in-space partitions are disabled by host policy.' };
    }
    if (
      target.kind !== 'personal-in-space' ||
      !SPACE_ID.test(target.parentSpaceId) ||
      target.parentSpaceId === PO_PERSONAL_SPACE
    ) {
      return { eligible: false, ineligibleReason: 'Invalid personal-in-space partition target.' };
    }
    const reqIssuer = requester.principal?.issuer?.trim();
    const reqSubject = requester.principal?.subject?.trim();
    if (!reqIssuer || !reqSubject) {
      return { eligible: false, ineligibleReason: 'Authenticated caller identity is required.' };
    }
    const starterIssuer = sessionTarget.starter?.principal?.issuer?.trim();
    const starterSubject = sessionTarget.starter?.principal?.subject?.trim();
    if (!starterIssuer || !starterSubject || starterIssuer !== reqIssuer || starterSubject !== reqSubject) {
      return {
        eligible: false,
        ineligibleReason: 'Unavailable: session belongs to another person, not this personal partition.',
      };
    }
    if (sessionTarget.audience.visibility !== 'private' || sessionTarget.audience.sharedWithOthers) {
      return {
        eligible: false,
        ineligibleReason: 'Unavailable: session audience is wider than this personal partition.',
      };
    }
    const reqOrg = requester.org?.trim() || undefined;
    const starterOrg = sessionTarget.starter?.org?.trim() || undefined;
    const audienceOrg = sessionTarget.audience.org?.trim() || undefined;
    if (starterOrg !== reqOrg || audienceOrg !== reqOrg) {
      return {
        eligible: false,
        ineligibleReason: 'Unavailable: session org does not match this personal partition.',
      };
    }
    const starterPartition = await resolvePartitionLocation(sessionTarget.starter!, target, signal);
    if (
      !starterPartition ||
      starterPartition.partitionId !== pinnedPartition.partitionId ||
      starterPartition.key !== pinnedPartition.key ||
      starterPartition.providerIdentity !== pinnedPartition.providerIdentity ||
      starterPartition.parentSpaceId !== pinnedPartition.parentSpaceId ||
      starterPartition.parentIncarnation !== pinnedPartition.parentIncarnation ||
      starterPartition.root !== pinnedPartition.root ||
      starterPartition.coordinatorKey !== pinnedPartition.coordinatorKey
    ) {
      return {
        eligible: false,
        ineligibleReason: 'Unavailable: parent space access, provider, or incarnation changed.',
      };
    }
    return { eligible: true };
  };

  return {
    async findSpaceFile(caller, raw, signal) {
      signal.throwIfAborted();
      const location = isHostOwner(caller) ? personal : await run(resolvePersonal(caller), signal);
      const own = matchSpaceFile(path, PO_PERSONAL_SPACE, location.root, raw);
      if (own) return own;

      // Only custom roots live under .meta. Providers can mount anywhere, including a workspace.
      if (relativeUnder(path, path.join(usersRoot, '.meta'), raw) && readFs()) {
        const base = path.join(await run(callerMetaRoot(caller), signal), 'custom');
        if (relativeUnder(path, base, raw)) {
          const manifest = await run(readCustomManifest(caller), signal);
          for (const { id } of manifest.spaces) {
            if (id === PO_PERSONAL_SPACE || state.read().providers.has(id)) continue;
            const match = matchSpaceFile(path, id, path.join(base, id), raw);
            if (match) return match;
          }
        }
      }
      for (const { provider } of state.read().providers.values()) {
        signal.throwIfAborted();
        const external = await availableProvider(provider, caller, signal);
        if (!external) continue;
        const match = matchSpaceFile(path, provider.id, external.root, raw);
        if (match) return match;
      }
      return undefined;
    },

    async spaces(caller, signal) {
      signal.throwIfAborted();
      const found: PoSpaceInfo[] = [
        { id: PO_PERSONAL_SPACE, label: 'Personal', kind: 'personal', capabilities: PO_PERSONAL_SPACE_CAPABILITIES },
      ];
      const manifest = readFs() ? await run(readCustomManifest(caller), signal) : undefined;
      for (const custom of manifest?.spaces ?? []) {
        found.push({
          id: custom.id,
          label: custom.label,
          kind: 'custom',
          capabilities: PO_CUSTOM_SPACE_CAPABILITIES,
        });
      }
      for (const { provider } of state.read().providers.values()) {
        signal.throwIfAborted();
        // A provider that fails is left out of the list rather than hiding Personal and the others.
        const location = await availableProvider(provider, caller, signal);
        if (location) {
          found.push({
            id: provider.id,
            label: location.label ?? provider.label,
            kind: 'provider',
            capabilities: normalizeProviderCapabilities(provider, location),
          });
        }
      }
      return found;
    },

    resolve,

    async moveIn(caller, id, source, signal) {
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      // Unknown and refused spaces look the same, so a caller learns nothing about spaces it may not use.
      if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      if (!resolved.info.capabilities.moveIn)
        throw new ArtifactAccessError({ message: 'This space does not accept moved files.', status: 403 });
      signal.throwIfAborted();
      return lock.run(
        resolved.coordinatorKey,
        mutation(
          Effect.gen(function* () {
            const moved = yield* io(() =>
              moveArtifact(path, source.root, resolved.location.root, source.path, source.visible, readFs()),
            );
            return { path: source.path, reference: `@space:${id}/${source.path}`, ...moved };
          }),
        ),
        signal,
      );
    },

    async createSpace(caller, rawLabel, signal) {
      signal.throwIfAborted();
      const files = requireFs(readFs());
      const label = normalizeLabel(rawLabel);
      const metaRoot = await run(callerMetaRoot(caller), signal);
      return lock.run(
        metaRoot,
        mutation(
          Effect.gen(function* () {
            const manifest = yield* readCustomManifest(caller);
            if (manifest.spaces.some((s) => s.label.toLowerCase() === label.toLowerCase()))
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `A space named "${label}" already exists.`, status: 409 }),
              );
            let id = slugifyLabel(label);
            let counter = 2;
            while (
              id === PO_PERSONAL_SPACE ||
              state.read().providers.has(id) ||
              manifest.spaces.some((s) => s.id === id)
            ) {
              id = `${slugifyLabel(label).slice(0, 34)}-${counter}`;
              counter += 1;
            }
            const root = yield* customSpaceRoot(caller, id);
            const made = yield* io(() => files.createDir(root, { recursive: true }, BACKGROUND_CONTEXT));
            if (!made.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({
                  message: `Could not create space folder: ${made.error.message}`,
                  status: 503,
                }),
              );
            const record: CustomSpaceRecord = { id, label, createdAt: Date.now(), incarnation: randomEntryId() };
            yield* writeCustomManifest(caller, { spaces: [...manifest.spaces, record] });
            return { id, label, kind: 'custom' as const, capabilities: PO_CUSTOM_SPACE_CAPABILITIES };
          }),
        ),
        signal,
      );
    },

    async renameSpace(caller, id, rawLabel, signal) {
      signal.throwIfAborted();
      requireFs(readFs());
      if (id === PO_PERSONAL_SPACE || state.read().providers.has(id))
        throw new ArtifactAccessError({ message: 'This space cannot be renamed.', status: 403 });
      const label = normalizeLabel(rawLabel);
      const metaRoot = await run(callerMetaRoot(caller), signal);
      return lock.run(
        metaRoot,
        mutation(
          Effect.gen(function* () {
            const manifest = yield* readCustomManifest(caller);
            const existing = manifest.spaces.find((s) => s.id === id);
            if (!existing)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 }),
              );
            if (manifest.spaces.some((s) => s.id !== id && s.label.toLowerCase() === label.toLowerCase()))
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `A space named "${label}" already exists.`, status: 409 }),
              );
            const updated = manifest.spaces.map((s) => (s.id === id ? { ...s, label } : s));
            yield* writeCustomManifest(caller, { spaces: updated });
            return { id, label, kind: 'custom' as const, capabilities: PO_CUSTOM_SPACE_CAPABILITIES };
          }),
        ),
        signal,
      );
    },

    async deleteSpace(caller, id, expectedInventoryDigest, signal) {
      signal.throwIfAborted();
      const files = requireFs(readFs());
      if (id === PO_PERSONAL_SPACE || state.read().providers.has(id))
        throw new ArtifactAccessError({ message: 'This space cannot be deleted.', status: 403 });
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      if (!resolved || resolved.info.kind !== 'custom')
        throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      const metaRoot = await run(callerMetaRoot(caller), signal);
      return runWithLocks(
        [metaRoot, resolved.coordinatorKey],
        mutation(
          Effect.gen(function* () {
            const manifest = yield* readCustomManifest(caller);
            const existing = manifest.spaces.find((s) => s.id === id);
            if (!existing)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 }),
              );
            const listing = yield* listTree(path, files, resolved.location.root, signal);
            if (expectedInventoryDigest && listing.inventoryDigest !== expectedInventoryDigest)
              return yield* Effect.fail(
                new ArtifactAccessError({
                  message: 'Space contents changed before deletion. Refresh and try again.',
                  status: 409,
                }),
              );
            const entryId = randomEntryId();
            const entryDir = path.join(yield* trashRoot(caller), entryId);
            const payloadDir = path.join(entryDir, 'payload');
            const copied = yield* copyTree(path, files, resolved.location.root, payloadDir, signal);
            const trashEntry: PoSpaceTrashEntry = {
              entryId,
              kind: 'space',
              spaceId: existing.id,
              spaceLabel: existing.label,
              name: existing.label,
              deletedAt: Date.now(),
              itemCount: copied.itemCount,
              size: copied.size,
            };
            const wroteMeta = yield* io(() =>
              files.writeFile(
                path.join(entryDir, 'meta.json'),
                JSON.stringify(trashEntry, null, 2),
                BACKGROUND_CONTEXT,
              ),
            );
            if (!wroteMeta.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({
                  message: `Could not record trash metadata: ${wroteMeta.error.message}`,
                  status: 503,
                }),
              );
            yield* writeCustomManifest(caller, { spaces: manifest.spaces.filter((s) => s.id !== id) });
            yield* io(() => files.remove(resolved.location.root, { recursive: true, force: true }, BACKGROUND_CONTEXT));
            return { trashEntry };
          }),
        ),
        signal,
      );
    },

    async list(caller, id, signal): Promise<PoSpaceListingResult> {
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      const files = requireFs(readFs());
      return run(listTree(path, files, resolved.location.root, signal), signal);
    },

    async createFolder(caller, id, folderPath, signal): Promise<PoSpaceFolderStat> {
      const rel = validateRelativePath(folderPath);
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      if (!resolved.info.capabilities.writeFiles)
        throw new ArtifactAccessError({ message: 'This space is read-only.', status: 403 });
      const files = requireFs(readFs());
      return lock.run(
        resolved.coordinatorKey,
        mutation(
          Effect.gen(function* () {
            const target = path.join(resolved.location.root, rel);
            const exists = yield* io(() => files.exists(target, BACKGROUND_CONTEXT));
            if (exists.ok && exists.value)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'An item with this name already exists.', status: 409 }),
              );
            const made = yield* io(() => files.createDir(target, { recursive: true }, BACKGROUND_CONTEXT));
            if (!made.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `Could not create folder: ${made.error.message}`, status: 503 }),
              );
            return { path: rel, name: path.basename(rel), modifiedAt: Date.now() };
          }),
        ),
        signal,
      );
    },

    createFile,
    get writeStream() {
      return readFs()?.writeSpaceStream ? persistFile : undefined;
    },

    writeFile(caller, id, filePath, content, options, signal) {
      return options?.createOnly
        ? createFile(caller, id, filePath, content, signal)
        : persistFile(caller, id, filePath, content, options, signal);
    },

    async renameEntry(caller, id, fromRaw, toRaw, signal) {
      const fromPath = validateRelativePath(fromRaw);
      const toPath = validateRelativePath(toRaw);
      if (fromPath === toPath) return { path: toPath, kind: 'file' };
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      if (!resolved.info.capabilities.writeFiles || !resolved.info.capabilities.deleteFiles)
        throw new ArtifactAccessError({ message: 'This space does not allow renaming items.', status: 403 });
      const files = requireFs(readFs());
      return lock.run(
        resolved.coordinatorKey,
        mutation(
          Effect.gen(function* () {
            const source = path.join(resolved.location.root, fromPath);
            const destination = path.join(resolved.location.root, toPath);
            const info = yield* io(() => files.fileInfo(source, BACKGROUND_CONTEXT));
            if (!info.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'The item no longer exists.', status: 404 }),
              );
            const exists = yield* io(() => files.exists(destination, BACKGROUND_CONTEXT));
            if (exists.ok && exists.value)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'An item with this name already exists.', status: 409 }),
              );
            const made = yield* io(() =>
              files.createDir(path.dirname(destination), { recursive: true }, BACKGROUND_CONTEXT),
            );
            if (!made.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `Could not prepare folder: ${made.error.message}`, status: 503 }),
              );
            const renamed = yield* io(() => files.renameFile(source, destination, BACKGROUND_CONTEXT));
            if (!renamed.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: `Could not rename item: ${renamed.error.message}`, status: 503 }),
              );
            return { path: toPath, kind: info.value.kind === 'directory' ? ('folder' as const) : ('file' as const) };
          }),
        ),
        signal,
      );
    },

    async moveEntry(caller, fromSpaceId, fromRaw, toSpaceId, toRaw, signal): Promise<PoSpaceMoved> {
      const fromPath = validateRelativePath(fromRaw);
      const toPath = validateRelativePath(toRaw ?? fromPath);
      const from = await run(resolveWithMeta(caller, fromSpaceId, signal), signal);
      const to = await run(resolveWithMeta(caller, toSpaceId, signal), signal);
      if (!from || !to) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      if (!from.info.capabilities.moveOut)
        throw new ArtifactAccessError({ message: 'Items cannot be moved out of this space.', status: 403 });
      if (!to.info.capabilities.moveIn)
        throw new ArtifactAccessError({ message: 'Items cannot be moved into this space.', status: 403 });
      const files = requireFs(readFs());
      return runWithLocks(
        [from.coordinatorKey, to.coordinatorKey],
        mutation(
          Effect.gen(function* () {
            const source = path.join(from.location.root, fromPath);
            const destination = path.join(to.location.root, toPath);
            const info = yield* io(() => files.fileInfo(source, BACKGROUND_CONTEXT));
            if (!info.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'The item no longer exists.', status: 404 }),
              );
            const exists = yield* io(() => files.exists(destination, BACKGROUND_CONTEXT));
            if (exists.ok && exists.value)
              return yield* Effect.fail(
                new ArtifactAccessError({
                  message: 'An item with this name already exists in the destination space.',
                  status: 409,
                }),
              );
            yield* copyTree(path, files, source, destination, signal);
            if (info.value.kind === 'file') {
              const [srcBytes, dstBytes] = yield* Effect.all(
                [
                  io(() => files.readBinaryFile(source, BACKGROUND_CONTEXT)),
                  io(() => files.readBinaryFile(destination, BACKGROUND_CONTEXT)),
                ],
                { concurrency: 2 },
              );
              if (
                !srcBytes.ok ||
                !dstBytes.ok ||
                (yield* io(() => sha256Hex(srcBytes.value))) !== (yield* io(() => sha256Hex(dstBytes.value)))
              ) {
                yield* io(() => files.remove(destination, { recursive: true, force: true }, BACKGROUND_CONTEXT));
                return yield* Effect.fail(
                  new ArtifactAccessError({
                    message: 'Verification failed after copying to destination.',
                    status: 503,
                  }),
                );
              }
            }
            const removed = yield* io(() => files.remove(source, { recursive: true, force: true }, BACKGROUND_CONTEXT));
            const reference = `@space:${toSpaceId}/${toPath}`;
            if (!removed.ok) {
              return {
                path: toPath,
                reference,
                partial: `Copied to ${to.info.label}, but the original in ${from.info.label} could not be removed.`,
              };
            }
            return { path: toPath, reference };
          }),
        ),
        signal,
      );
    },

    async deleteEntry(caller, id, entryRaw, expectedInventoryDigest, signal): Promise<PoSpaceDeleteResult> {
      const rel = validateRelativePath(entryRaw);
      const resolved = await run(resolveWithMeta(caller, id, signal), signal);
      if (!resolved) throw new ArtifactAccessError({ message: 'This space is unavailable.', status: 404 });
      if (!resolved.info.capabilities.deleteFiles)
        throw new ArtifactAccessError({ message: 'This space does not allow deleting items.', status: 403 });
      const files = requireFs(readFs());
      return lock.run(
        resolved.coordinatorKey,
        mutation(
          Effect.gen(function* () {
            const target = path.join(resolved.location.root, rel);
            const info = yield* io(() => files.fileInfo(target, BACKGROUND_CONTEXT));
            if (!info.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({ message: 'The item no longer exists.', status: 404 }),
              );
            if (expectedInventoryDigest) {
              const listing = yield* listTree(path, files, resolved.location.root, signal);
              if (listing.inventoryDigest !== expectedInventoryDigest)
                return yield* Effect.fail(
                  new ArtifactAccessError({
                    message: 'Space contents changed before deletion. Refresh and try again.',
                    status: 409,
                  }),
                );
            }
            const entryId = randomEntryId();
            const entryDir = path.join(yield* trashRoot(caller), entryId);
            const payloadPath = path.join(entryDir, 'payload');
            const copied = yield* copyTree(path, files, target, payloadPath, signal);
            const trashEntry: PoSpaceTrashEntry = {
              entryId,
              kind: info.value.kind === 'directory' ? ('folder' as const) : ('file' as const),
              spaceId: resolved.info.id,
              spaceLabel: resolved.info.label,
              originalPath: rel,
              name: path.basename(rel),
              deletedAt: Date.now(),
              itemCount: copied.itemCount,
              size: copied.size,
            };
            const wroteMeta = yield* io(() =>
              files.writeFile(
                path.join(entryDir, 'meta.json'),
                JSON.stringify(trashEntry, null, 2),
                BACKGROUND_CONTEXT,
              ),
            );
            if (!wroteMeta.ok)
              return yield* Effect.fail(
                new ArtifactAccessError({
                  message: `Could not record trash metadata: ${wroteMeta.error.message}`,
                  status: 503,
                }),
              );
            yield* io(() => files.remove(target, { recursive: true, force: true }, BACKGROUND_CONTEXT));
            return { trashEntry };
          }),
        ),
        signal,
      );
    },

    async listTrash(caller, signal): Promise<PoSpaceTrashEntry[]> {
      signal.throwIfAborted();
      const files = readFs();
      if (!files) return [];
      const root = await run(trashRoot(caller), signal);
      const result = await run(
        Effect.gen(function* () {
          const entries = yield* io(() => files.listDir(root, BACKGROUND_CONTEXT));
          if (!entries.ok) return [];
          const metadata = yield* Effect.forEach(
            entries.value.filter((entry) => entry.kind === 'directory'),
            (entry) =>
              io(() => files.readTextFile(path.join(entry.path, 'meta.json'), BACKGROUND_CONTEXT)).pipe(
                Effect.flatMap((meta) => {
                  if (!meta.ok) return Effect.succeed(undefined);
                  try {
                    const parsed = JSON.parse(meta.value) as PoSpaceTrashEntry;
                    if (parsed && typeof parsed.entryId === 'string') return Effect.succeed(parsed);
                  } catch (error) {
                    return Effect.logWarning('[po-space] Ignoring malformed trash entry metadata.', {
                      entry: entry.name,
                      error,
                    }).pipe(
                      Effect.updateService(
                        Logger.CurrentLoggers,
                        (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                      ),
                      Effect.as(undefined),
                    );
                  }
                  return Effect.succeed(undefined);
                }),
              ),
            { concurrency: 8 },
          );
          return metadata.filter((entry) => entry !== undefined);
        }),
        signal,
      );
      result.sort((a, b) => b.deletedAt - a.deletedAt);
      return result;
    },

    async restoreTrash(caller, entryId, options, signal): Promise<PoSpaceRestoreResult> {
      signal.throwIfAborted();
      if (!ENTRY_ID.test(entryId)) throw new ArtifactAccessError({ message: 'Invalid trash entry id.', status: 400 });
      const files = requireFs(readFs());
      const entryDir = path.join(await run(trashRoot(caller), signal), entryId);
      const metaRead = await files.readTextFile(path.join(entryDir, 'meta.json'), BACKGROUND_CONTEXT);
      if (!metaRead.ok) throw new ArtifactAccessError({ message: 'Deleted item not found.', status: 404 });
      const meta = JSON.parse(metaRead.value) as PoSpaceTrashEntry;
      const payloadPath = path.join(entryDir, 'payload');
      const metaRoot = await run(callerMetaRoot(caller), signal);

      if (meta.kind === 'space') {
        return lock.run(
          metaRoot,
          mutation(
            Effect.gen(function* () {
              const manifest = yield* readCustomManifest(caller);
              if (manifest.spaces.some((s) => s.id === meta.spaceId))
                return yield* Effect.fail(
                  new ArtifactAccessError({ message: `Space "${meta.spaceLabel}" already exists.`, status: 409 }),
                );
              let label = meta.spaceLabel;
              if (manifest.spaces.some((s) => s.label.toLowerCase() === label.toLowerCase())) {
                if (!options?.renameOnConflict)
                  return yield* Effect.fail(
                    new ArtifactAccessError({ message: `A space named "${label}" already exists.`, status: 409 }),
                  );
                let n = 1;
                while (manifest.spaces.some((s) => s.label.toLowerCase() === label.toLowerCase())) {
                  label = n === 1 ? `${meta.spaceLabel} (restored)` : `${meta.spaceLabel} (restored ${n})`;
                  n += 1;
                }
              }
              const targetRoot = yield* customSpaceRoot(caller, meta.spaceId);
              yield* copyTree(path, files, payloadPath, targetRoot, signal);
              yield* writeCustomManifest(caller, {
                spaces: [...manifest.spaces, { id: meta.spaceId, label, createdAt: Date.now() }],
              });
              yield* io(() => files.remove(entryDir, { recursive: true, force: true }, BACKGROUND_CONTEXT));
              return { restoredKind: 'space' as const, spaceId: meta.spaceId, label };
            }),
          ),
          signal,
        );
      }

      const resolved = await run(resolveWithMeta(caller, meta.spaceId, signal), signal);
      if (!resolved)
        throw new ArtifactAccessError({ message: 'The original space is no longer available.', status: 404 });
      if (!resolved.info.capabilities.writeFiles)
        throw new ArtifactAccessError({ message: 'This space is read-only.', status: 403 });
      return lock.run(
        resolved.coordinatorKey,
        mutation(
          Effect.gen(function* () {
            const original = validateRelativePath(meta.originalPath ?? meta.name);
            let rel = original;
            let target = path.join(resolved.location.root, rel);
            const taken = yield* io(() => files.exists(target, BACKGROUND_CONTEXT));
            if (taken.ok && taken.value) {
              if (!options?.renameOnConflict)
                return yield* Effect.fail(
                  new ArtifactAccessError({
                    message: `"${original}" already exists in ${resolved.info.label}.`,
                    status: 409,
                  }),
                );
              let n = 1;
              while (true) {
                rel = splitRestoredName(original, n);
                target = path.join(resolved.location.root, rel);
                const check = yield* io(() => files.exists(target, BACKGROUND_CONTEXT));
                if (!check.ok || !check.value) break;
                n += 1;
              }
            }
            yield* copyTree(path, files, payloadPath, target, signal);
            yield* io(() => files.remove(entryDir, { recursive: true, force: true }, BACKGROUND_CONTEXT));
            return { restoredKind: meta.kind, spaceId: resolved.info.id, path: rel };
          }),
        ),
        signal,
      );
    },

    async purgeTrash(caller, entryId, signal): Promise<void> {
      signal.throwIfAborted();
      if (!ENTRY_ID.test(entryId)) throw new ArtifactAccessError({ message: 'Invalid trash entry id.', status: 400 });
      const files = requireFs(readFs());
      const entryDir = path.join(await run(trashRoot(caller), signal), entryId);
      const exists = await files.exists(entryDir, BACKGROUND_CONTEXT);
      if (!exists.ok || !exists.value)
        throw new ArtifactAccessError({ message: 'Deleted item not found.', status: 404 });
      await files.remove(entryDir, { recursive: true, force: true }, BACKGROUND_CONTEXT);
    },

    async checkSessionEligibility(
      requester,
      spaceId,
      filePath,
      target: PoSpaceSessionTarget,
      signal,
    ): Promise<PoSpaceSessionEligibility> {
      signal.throwIfAborted();
      validateRelativePath(filePath);
      const resolved = await run(resolveWithMeta(requester, spaceId, signal), signal);
      if (!resolved) return { eligible: false, ineligibleReason: 'This space is unavailable.' };
      const kind: PoSpaceKind = resolved.info.kind;
      if (kind === 'personal' || kind === 'custom') {
        if (!samePerson(requester, target.starter)) {
          return {
            eligible: false,
            ineligibleReason: `Unavailable: session belongs to another person, not ${resolved.info.label}`,
          };
        }
        if (target.audience.visibility !== 'private' || target.audience.sharedWithOthers) {
          return {
            eligible: false,
            ineligibleReason: `Unavailable: session audience is wider than ${resolved.info.label}`,
          };
        }
        return { eligible: true };
      }
      // Provider space (e.g. Shared): verify target starter also resolves this space and org matches if shared.
      const starterCaller = target.starter ?? requester;
      const starterResolved = await run(resolveWithMeta(starterCaller, spaceId, signal), signal);
      if (!starterResolved) {
        return {
          eligible: false,
          ineligibleReason: `Unavailable: session starter does not have access to ${resolved.info.label}`,
        };
      }
      if (
        target.audience.visibility === 'team' &&
        target.audience.org !== undefined &&
        requester.org !== undefined &&
        target.audience.org !== requester.org
      ) {
        return {
          eligible: false,
          ineligibleReason: `Unavailable: session org does not match ${resolved.info.label}`,
        };
      }
      return { eligible: true };
    },

    async resolveForSession(requester, spaceId, filePath, target, signal) {
      signal.throwIfAborted();
      validateRelativePath(filePath);
      const resolved = await run(resolveWithMeta(requester, spaceId, signal), signal);
      if (!resolved) return undefined;
      const eligibility = await this.checkSessionEligibility(requester, spaceId, filePath, target, signal);
      if (!eligibility.eligible) {
        throw new ArtifactAccessError({
          message: eligibility.ineligibleReason ?? 'Session is not eligible for this space item.',
          status: 403,
        });
      }
      return { location: resolved.location, info: resolved.info };
    },

    async resolvePartition(
      caller: PoSpaceCaller,
      target: PoSpacePartitionTarget,
      signal: AbortSignal,
    ): Promise<PoSpacePartitionLocation | undefined> {
      return resolvePartitionLocation(caller, target, signal);
    },

    async checkPartitionSessionEligibility(
      requester: PoSpaceCaller,
      target: PoSpacePartitionTarget,
      filePath: string,
      sessionTarget: PoSpaceSessionTarget,
      signal: AbortSignal,
    ): Promise<PoSpaceSessionEligibility> {
      signal.throwIfAborted();
      validateRelativePath(filePath);
      if (!personalPartitions?.enabled) {
        return { eligible: false, ineligibleReason: 'Personal-in-space partitions are disabled by host policy.' };
      }
      if (
        target.kind !== 'personal-in-space' ||
        !SPACE_ID.test(target.parentSpaceId) ||
        target.parentSpaceId === PO_PERSONAL_SPACE
      ) {
        return { eligible: false, ineligibleReason: 'Invalid personal-in-space partition target.' };
      }
      const reqIssuer = requester.principal?.issuer?.trim();
      const reqSubject = requester.principal?.subject?.trim();
      if (!reqIssuer || !reqSubject) {
        return { eligible: false, ineligibleReason: 'Authenticated caller identity is required.' };
      }
      const partition = await resolvePartitionLocation(requester, target, signal);
      if (!partition) {
        return { eligible: false, ineligibleReason: 'This personal partition is unavailable.' };
      }
      return checkPinnedPartitionEligibility(requester, target, filePath, sessionTarget, partition, signal);
    },

    async resolvePartitionForSession(
      requester: PoSpaceCaller,
      target: PoSpacePartitionTarget,
      filePath: string,
      sessionTarget: PoSpaceSessionTarget,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      validateRelativePath(filePath);
      const location = await resolvePartitionLocation(requester, target, signal);
      if (!location) return undefined;
      const eligibility = await checkPinnedPartitionEligibility(
        requester,
        target,
        filePath,
        sessionTarget,
        location,
        signal,
      );
      if (!eligibility.eligible) {
        throw new ArtifactAccessError({
          message: eligibility.ineligibleReason ?? 'Session is not eligible for this personal partition.',
          status: 403,
        });
      }
      return {
        location,
        info: {
          id: location.partitionId,
          label: 'Personal',
          kind: 'personal' as const,
          capabilities: PO_PERSONAL_SPACE_CAPABILITIES,
        },
      };
    },

    setOwner(read) {
      const owner = { read };
      state.update((current) => ({ ...current, owner }));
      return () => {
        if (!state.aborted && state.read().owner === owner)
          state.update((current) => ({ ...current, owner: undefined }));
      };
    },

    registerProvider(provider) {
      const { id } = provider;
      if (!SPACE_ID.test(id) || id === PO_PERSONAL_SPACE) throw new Error(`Space id "${id}" is reserved or malformed.`);
      if (state.read().providers.has(id)) throw new Error(`Space "${id}" is already provided.`);
      const entry = { provider };
      state.update((current) => ({ ...current, providers: new Map(current.providers).set(id, entry) }));
      return () => {
        if (state.aborted || state.read().providers.get(id) !== entry) return;
        state.update((current) => {
          const providers = new Map(current.providers);
          providers.delete(id);
          return { ...current, providers };
        });
      };
    },
  };
}
