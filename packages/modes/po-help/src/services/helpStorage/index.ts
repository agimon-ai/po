import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, type Path, Result, Schedule, Semaphore } from 'effect';

import { HelpSourceError } from '../../dataTypes/helpSourceError';
import type { PoHelpContribution, PoHelpSkill } from '../../schemas/helpService';
import type { HelpPackageIdentity, HelpSkillMaterializer, ResolvedHelpIndex } from '../../types/help';
import { helpError, helpIo, runStandaloneHelp } from '../helpEffects';
import { renderHelpSkillWrapper } from '../llmsContent';

const PACKAGE_MANIFEST = 'package.json';
const HELP_INDEX_PATH = 'llms.txt';
const CACHE_SCHEMA_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;
const COMPLETION_FILE = '.complete';
const CACHE_METADATA_FILE = 'metadata.json';
const WRAPPER_DIRECTORY = 'wrappers';
const SKILL_FILE = 'SKILL.md';
const EXACT_SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;

const FILE_ERROR_CODES: Partial<Record<FileError['code'], string>> = {
  already_exists: 'EEXIST',
  not_found: 'ENOENT',
  not_directory: 'ENOTDIR',
};

export interface HelpMutationCoordinator {
  run<T, E>(key: string, operation: Effect.Effect<T, E>): Effect.Effect<T, E>;
}

export function createHelpMutationCoordinator(): HelpMutationCoordinator {
  const entries = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  return {
    run(key, operation) {
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = entries.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
          entry.users++;
          entries.set(key, entry);
          return entry;
        }),
        (entry) => entry.gate.withPermits(1)(operation),
        (entry) =>
          Effect.sync(() => {
            if (--entry.users === 0) entries.delete(key);
          }),
      );
    },
  };
}

export interface HelpStorageHost {
  readonly fileSystem: FileSystem;
  readonly path: Path.Path;
  readonly coordinator?: HelpMutationCoordinator;
}

interface CacheMetadata {
  schemaVersion: typeof CACHE_SCHEMA_VERSION;
  source: string;
  version: string;
  path: typeof HELP_INDEX_PATH;
  integrity: string;
  digest: string;
  referenceBase: string;
}

export interface CachedHelpIndex {
  bytes: Uint8Array;
  filePath: string;
  integrity: string;
  digest: string;
  referenceBase: string;
}

export function helpFileError(error: FileError): HelpSourceError {
  const nativeCode = error.nativeCode ?? FILE_ERROR_CODES[error.code];
  const cause = Object.assign(new Error(error.message), nativeCode ? { code: nativeCode } : undefined);
  const message =
    nativeCode && !error.message.includes(nativeCode) ? `${error.message} (${nativeCode})` : error.message;
  return new HelpSourceError({ message, cause });
}

const cancelled = () => Effect.fail(new HelpSourceError({ message: 'Help activation was cancelled.' }));
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isContained(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function unwrapFileResult<A>(
  read: () => Promise<{ ok: true; value: A } | { ok: false; error: FileError }>,
): Effect.Effect<A, HelpSourceError> {
  return helpIo(read).pipe(
    Effect.flatMap((result) => (result.ok ? Effect.succeed(result.value) : Effect.fail(helpFileError(result.error)))),
  );
}

const readManifest = Effect.fnUntraced(function* (fileSystem: FileSystem, filePath: string) {
  const text = yield* Effect.result(unwrapFileResult(() => fileSystem.readTextFile(filePath, BACKGROUND_CONTEXT)));
  if (Result.isFailure(text) && text.failure.code === 'ENOENT') return undefined;
  const parsed = yield* (
    Result.isFailure(text)
      ? Effect.fail(text.failure)
      : Effect.try({ try: () => JSON.parse(text.success) as unknown, catch: helpError })
  ).pipe(
    Effect.mapError(
      (error) =>
        new HelpSourceError({ message: 'Cannot read Help package manifest at ' + filePath + ': ' + error.message }),
    ),
  );
  if (!isRecord(parsed))
    return yield* Effect.fail(
      new HelpSourceError({ message: 'Help package manifest at ' + filePath + ' must contain an object.' }),
    );
  return parsed;
});

export function resolveHelpPackageIdentity(
  moduleUrl: string,
  expectedSource: string,
  host: HelpStorageHost,
): Promise<HelpPackageIdentity> {
  return runStandaloneHelp(packageIdentity(moduleUrl, expectedSource, host));
}

export const packageIdentity = Effect.fnUntraced(function* (
  moduleUrl: string,
  expectedSource: string,
  host: HelpStorageHost,
) {
  const { fileSystem, path } = host;
  if (!NPM_PACKAGE_NAME_PATTERN.test(expectedSource))
    return yield* Effect.fail(
      new HelpSourceError({
        message: "Help source '" + expectedSource + "' must be a valid lowercase npm package name.",
      }),
    );
  const modulePath = yield* Effect.gen(function* () {
    const url = yield* Effect.try({ try: () => new URL(moduleUrl), catch: helpError });
    if (url.protocol !== 'file:') {
      return yield* Effect.fail(
        new HelpSourceError({ message: 'Help module URL must use file:, received ' + url.protocol }),
      );
    }
    const filePath = yield* path.fromFileUrl(url).pipe(Effect.mapError(helpError));
    return yield* unwrapFileResult(() => fileSystem.canonicalPath(filePath, BACKGROUND_CONTEXT));
  }).pipe(
    Effect.mapError(
      (error) =>
        new HelpSourceError({ message: "Invalid Help contributor module URL '" + moduleUrl + "': " + error.message }),
    ),
  );
  const moduleInfo = yield* unwrapFileResult(() => fileSystem.fileInfo(modulePath, BACKGROUND_CONTEXT));
  if (moduleInfo.kind !== 'file')
    return yield* Effect.fail(
      new HelpSourceError({ message: 'Help contributor module is not a regular file: ' + modulePath }),
    );
  let directory = path.dirname(modulePath);
  while (true) {
    const manifestPath = path.join(directory, PACKAGE_MANIFEST);
    const manifest = yield* readManifest(fileSystem, manifestPath);
    if (manifest !== undefined) {
      const source = manifest.name;
      const version = manifest.version;
      if (source !== expectedSource) {
        return yield* Effect.fail(
          new HelpSourceError({
            message: `Help source '${expectedSource}' does not match nearest package '${String(source)}'.`,
          }),
        );
      }
      if (typeof version !== 'string' || !EXACT_SEMVER_PATTERN.test(version)) {
        return yield* Effect.fail(
          new HelpSourceError({ message: `Help package '${expectedSource}' must declare an exact semantic version.` }),
        );
      }
      const packageRoot = yield* unwrapFileResult(() => fileSystem.canonicalPath(directory, BACKGROUND_CONTEXT));
      if (!isContained(path, packageRoot, modulePath))
        return yield* Effect.fail(
          new HelpSourceError({ message: 'Help contributor module escapes its resolved package root.' }),
        );
      return { source: expectedSource, version, packageRoot, modulePath };
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return yield* Effect.fail(
    new HelpSourceError({ message: `Cannot find a package manifest for Help contributor ${modulePath}.` }),
  );
});

export function defaultHelpCacheRoot(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
  path: Path.Path,
): string {
  return path.join(poHomeDirectory(homeDirectory, environment, path), 'llms-cache');
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return sha256(bytes);
}

function parseCacheMetadata(value: unknown, identity: HelpPackageIdentity): CacheMetadata | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.schemaVersion !== CACHE_SCHEMA_VERSION ||
    value.source !== identity.source ||
    value.version !== identity.version ||
    value.path !== HELP_INDEX_PATH ||
    typeof value.integrity !== 'string' ||
    typeof value.digest !== 'string' ||
    typeof value.referenceBase !== 'string'
  ) {
    return undefined;
  }
  return value as unknown as CacheMetadata;
}

function mutateCacheEntry<T>(
  coordinator: HelpMutationCoordinator,
  path: Path.Path,
  directory: string,
  operation: Effect.Effect<T, Error>,
) {
  return coordinator.run(path.resolve(directory), operation);
}

// Serialize only commit/discard across independent processes. Never steal an old guard:
// a slow writer can still own it. After a crash, clear the named guard with all writers stopped.
function commitEntry<A>(fileSystem: FileSystem, directory: string, operation: Effect.Effect<A, Error>) {
  const lock = directory + '.lock';
  const acquire = unwrapFileResult(() =>
    fileSystem.createDir(lock, { mode: PRIVATE_DIRECTORY_MODE, recursive: false }, BACKGROUND_CONTEXT),
  ).pipe(Effect.retry({ times: 100, while: (error) => error.code === 'EEXIST', schedule: Schedule.spaced(10) }));
  return Effect.acquireUseRelease(
    acquire,
    () => Effect.uninterruptible(operation),
    () => unwrapFileResult(() => fileSystem.remove(lock, { recursive: true, force: false }, BACKGROUND_CONTEXT)),
  );
}

function regularFile(fileSystem: FileSystem, filePath: string) {
  return unwrapFileResult(() => fileSystem.fileInfo(filePath, BACKGROUND_CONTEXT)).pipe(
    Effect.map((metadata) => metadata.kind === 'file'),
    Effect.catchIf(
      (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR',
      () => Effect.succeed(false),
    ),
  );
}

const remove = (fileSystem: FileSystem, directory: string) =>
  unwrapFileResult(() => fileSystem.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));

// Let each issued filesystem mutation settle before releasing the permit or removing its directory.
function stage<A>(fileSystem: FileSystem, directory: string, write: (temporary: string) => Effect.Effect<A, Error>) {
  const temporary = directory + '.' + crypto.randomUUID() + '.tmp';
  return Effect.acquireUseRelease(
    unwrapFileResult(() =>
      fileSystem.createDir(temporary, { mode: PRIVATE_DIRECTORY_MODE, recursive: false }, BACKGROUND_CONTEXT),
    ),
    () => Effect.uninterruptible(write(temporary)),
    () => remove(fileSystem, temporary),
  );
}

const writePrivate = (fileSystem: FileSystem, filePath: string, content: string | Uint8Array) =>
  Effect.gen(function* () {
    if (fileSystem.writeFileWithOptions) {
      yield* unwrapFileResult(() =>
        fileSystem.writeFileWithOptions!(filePath, content, { mode: PRIVATE_FILE_MODE }, BACKGROUND_CONTEXT),
      );
      return;
    }
    yield* unwrapFileResult(() => fileSystem.writeFile(filePath, content, BACKGROUND_CONTEXT));
    if (fileSystem.setMode) {
      yield* unwrapFileResult(() => fileSystem.setMode!(filePath, PRIVATE_FILE_MODE, BACKGROUND_CONTEXT));
    }
  });

export class HelpIndexCache {
  readonly root: string;
  readonly fileSystem: FileSystem;
  readonly path: Path.Path;
  private readonly coordinator: HelpMutationCoordinator;

  constructor(root: string, host: HelpStorageHost) {
    this.root = root;
    this.fileSystem = host.fileSystem;
    this.path = host.path;
    this.coordinator = host.coordinator ?? createHelpMutationCoordinator();
  }

  entryDirectory(identity: HelpPackageIdentity): string {
    const key = sha256Hex(`${identity.source}\0${identity.version}\0${HELP_INDEX_PATH}`);
    return this.path.join(this.root, key);
  }

  discard(identity: HelpPackageIdentity) {
    return runStandaloneHelp(this.discardEffect(identity));
  }
  discardEffect(identity: HelpPackageIdentity, expectedDigest?: string) {
    const { coordinator, fileSystem, path } = this;
    const directory = this.entryDirectory(identity);
    const check = this.inspect(identity);
    return mutateCacheEntry(
      coordinator,
      path,
      directory,
      Effect.gen(function* () {
        yield* unwrapFileResult(() =>
          fileSystem.createDir(
            path.dirname(directory),
            { mode: PRIVATE_DIRECTORY_MODE, recursive: true },
            BACKGROUND_CONTEXT,
          ),
        );
        yield* commitEntry(
          fileSystem,
          directory,
          Effect.gen(function* () {
            if (expectedDigest !== undefined && (yield* check)?.digest !== expectedDigest) return;
            yield* remove(fileSystem, directory);
          }),
        );
      }),
    );
  }
  read(identity: HelpPackageIdentity) {
    return runStandaloneHelp(this.readEffect(identity));
  }
  readEffect(identity: HelpPackageIdentity): Effect.Effect<CachedHelpIndex | undefined> {
    return this.inspect(identity).pipe(Effect.catch(() => Effect.undefined));
  }
  private inspect(identity: HelpPackageIdentity) {
    const { fileSystem, path } = this;
    const directory = this.entryDirectory(identity);
    const completionPath = path.join(directory, COMPLETION_FILE);
    const indexPath = path.join(directory, HELP_INDEX_PATH);
    const metadataPath = path.join(directory, CACHE_METADATA_FILE);
    return Effect.gen(function* () {
      if (
        !(yield* regularFile(fileSystem, completionPath)) ||
        !(yield* regularFile(fileSystem, indexPath)) ||
        !(yield* regularFile(fileSystem, metadataPath))
      )
        return undefined;
      const raw = yield* unwrapFileResult(() => fileSystem.readTextFile(metadataPath, BACKGROUND_CONTEXT));
      const metadata = yield* Effect.try({
        try: () => parseCacheMetadata(JSON.parse(raw), identity),
        catch: (cause) => new HelpSourceError({ message: 'Invalid help cache metadata.', cause }),
      }).pipe(Effect.catch(() => Effect.undefined));
      if (!metadata) return undefined;
      const bytes = yield* unwrapFileResult(() => fileSystem.readBinaryFile(indexPath, BACKGROUND_CONTEXT));
      if (sha256Hex(bytes) !== metadata.digest) return undefined;
      if (
        (yield* unwrapFileResult(() => fileSystem.readTextFile(completionPath, BACKGROUND_CONTEXT))).trim() !==
        metadata.digest
      )
        return undefined;
      return {
        bytes,
        filePath: indexPath,
        integrity: metadata.integrity,
        digest: metadata.digest,
        referenceBase: metadata.referenceBase,
      };
    });
  }
  publish(
    identity: HelpPackageIdentity,
    bytes: Uint8Array,
    integrity: string,
    referenceBase: string,
    signal: AbortSignal,
  ): Promise<CachedHelpIndex> {
    return runStandaloneHelp(this.publishEffect(identity, bytes, integrity, referenceBase, signal));
  }
  publishEffect(
    identity: HelpPackageIdentity,
    bytes: Uint8Array,
    integrity: string,
    referenceBase: string,
    signal: AbortSignal,
  ): Effect.Effect<CachedHelpIndex, Error> {
    const { coordinator, fileSystem, path, root } = this;
    const directory = this.entryDirectory(identity);
    const read = this.inspect(identity);
    return mutateCacheEntry(
      coordinator,
      path,
      directory,
      Effect.gen(function* () {
        if (signal.aborted) return yield* cancelled();
        const existing = yield* read;
        if (existing) return existing;
        yield* Effect.uninterruptible(
          unwrapFileResult(() =>
            fileSystem.createDir(root, { mode: PRIVATE_DIRECTORY_MODE, recursive: true }, BACKGROUND_CONTEXT),
          ),
        );
        const digest = sha256Hex(bytes);
        const metadata: CacheMetadata = {
          schemaVersion: CACHE_SCHEMA_VERSION,
          source: identity.source,
          version: identity.version,
          path: HELP_INDEX_PATH,
          integrity,
          digest,
          referenceBase,
        };
        return yield* stage(fileSystem, directory, (temporary) =>
          Effect.gen(function* () {
            yield* writePrivate(fileSystem, path.join(temporary, HELP_INDEX_PATH), bytes);
            yield* writePrivate(
              fileSystem,
              path.join(temporary, CACHE_METADATA_FILE),
              JSON.stringify(metadata, null, 2) + '\n',
            );
            if (signal.aborted) return yield* cancelled();
            yield* writePrivate(fileSystem, path.join(temporary, COMPLETION_FILE), digest + '\n');
            if (signal.aborted) return yield* cancelled();
            return yield* commitEntry(
              fileSystem,
              directory,
              Effect.gen(function* () {
                const winner = yield* read;
                if (winner) return winner;
                if (signal.aborted) return yield* cancelled();
                yield* remove(fileSystem, directory);
                yield* unwrapFileResult(() => fileSystem.renameFile(temporary, directory, BACKGROUND_CONTEXT));
                return {
                  bytes: Uint8Array.from(bytes),
                  filePath: path.join(directory, HELP_INDEX_PATH),
                  integrity,
                  digest,
                  referenceBase,
                };
              }),
            );
          }),
        );
      }),
    );
  }
}

export class DefaultHelpSkillMaterializer implements HelpSkillMaterializer {
  private readonly fileSystem: FileSystem;
  private readonly path: Path.Path;
  private readonly coordinator: HelpMutationCoordinator;

  constructor(
    private readonly cacheRoot: string,
    host: HelpStorageHost,
  ) {
    this.fileSystem = host.fileSystem;
    this.path = host.path;
    this.coordinator = host.coordinator ?? createHelpMutationCoordinator();
  }

  materialize(
    contribution: PoHelpContribution,
    index: ResolvedHelpIndex,
    signal: AbortSignal,
  ): Promise<readonly PoHelpSkill[]> {
    return runStandaloneHelp(this.materializeEffect(contribution, index, signal));
  }
  materializeEffect(contribution: PoHelpContribution, index: ResolvedHelpIndex, signal: AbortSignal) {
    const { cacheRoot: root, coordinator, fileSystem, path } = this;
    return Effect.forEach(contribution.skills, (descriptor) =>
      Effect.gen(function* () {
        if (signal.aborted) return yield* cancelled();
        const key = sha256Hex(
          [
            index.identity.source,
            index.identity.version,
            descriptor.name,
            descriptor.description,
            index.digest,
            index.filePath,
            index.referenceBase,
          ].join('\0'),
        );
        const directory = path.join(root, WRAPPER_DIRECTORY, key);
        const filePath = path.join(directory, SKILL_FILE);
        const content = yield* Effect.try({ try: () => renderHelpSkillWrapper(descriptor, index), catch: helpError });
        const matches = Effect.gen(function* () {
          return (
            (yield* regularFile(fileSystem, filePath)) &&
            (yield* unwrapFileResult(() => fileSystem.readTextFile(filePath, BACKGROUND_CONTEXT))) === content
          );
        });
        yield* mutateCacheEntry(
          coordinator,
          path,
          directory,
          Effect.gen(function* () {
            if (yield* matches) return;
            yield* Effect.uninterruptible(
              unwrapFileResult(() =>
                fileSystem.createDir(
                  path.dirname(directory),
                  { mode: PRIVATE_DIRECTORY_MODE, recursive: true },
                  BACKGROUND_CONTEXT,
                ),
              ),
            );
            yield* stage(fileSystem, directory, (temporary) =>
              Effect.gen(function* () {
                yield* writePrivate(fileSystem, path.join(temporary, SKILL_FILE), content);
                if (signal.aborted) return yield* cancelled();
                yield* commitEntry(
                  fileSystem,
                  directory,
                  Effect.gen(function* () {
                    if (yield* matches) return;
                    if (signal.aborted) return yield* cancelled();
                    yield* remove(fileSystem, directory);
                    yield* unwrapFileResult(() => fileSystem.renameFile(temporary, directory, BACKGROUND_CONTEXT));
                  }),
                );
              }),
            );
          }),
        );
        return {
          source: contribution.source,
          name: descriptor.name,
          description: descriptor.description,
          filePath,
          baseDir: directory,
        };
      }),
    );
  }
}
