import {
  BACKGROUND_CONTEXT,
  FileError,
  type FileSystem,
  getOrThrow,
  pathExists,
  type PackageContentRevisionCache,
  packageContentRevision,
  type RuntimePackageContent,
} from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

class PackageImportFailure extends Data.TaggedError('PackageImportFailure')<{ readonly cause: unknown }> {}
class PackageImportTimeoutFailure extends Data.TaggedError('PackageImportTimeoutFailure')<{
  readonly message: string;
}> {}
import { Hex } from 'effect/encoding';

import { cliHost, fileURLToPath, pathToFileURL } from '../../bin/hostBootstrap';

const { path } = cliHost;

const findPackageManifest = (request: string, parent: URL): string | undefined => {
  if (!cliHost.moduleLoader.findPackageJSON) throw new Error('Module manifest lookup is unavailable.');
  return cliHost.moduleLoader.findPackageJSON(request, parent);
};

function nodeModulesPaths(fromDirectory: string): string[] {
  const paths: string[] = [];
  let current = path.resolve(fromDirectory);
  for (;;) {
    if (path.basename(current) !== 'node_modules') paths.push(path.join(current, 'node_modules'));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return paths;
}

/** Realpath fragments of version-scoped package stores: a new version is a new path. */
const VERSIONED_STORES = ['.upm', '.pnpm'].map((store) => `${path.sep}node_modules${path.sep}${store}${path.sep}`);
/** Content-addressed catalog archive directories (`<runtime>/catalog/<sha256>`), immutable once unpacked. */
const CATALOG_STORE = new RegExp(
  `${path.sep === '\\' ? '\\\\' : '/'}runtime${path.sep === '\\' ? '\\\\' : '/'}catalog${path.sep === '\\' ? '\\\\' : '/'}[a-f0-9]{64}(?:${path.sep === '\\' ? '\\\\' : '/'}|$)`,
  'u',
);
export const SNAPSHOT_DIRECTORY = path.join('node_modules', '.po-snapshots');
const SETTLE_MS = 300;
const STABLE_ATTEMPTS = 5;
/**
 * How many settle intervals discovery and snapshots wait for files that vanished while it read them. A build
 * empties `dist` before writing it again, which takes a package a second or two.
 */
const VANISHED_ATTEMPTS = 20;
/** Build outputs a host never imports. */
const SKIPPED_SUFFIXES = ['.map', '.d.ts', '.d.mts', '.d.cts', '.tsbuildinfo'];

export interface PackageUrlOptions {
  readonly files?: FileSystem;
  readonly onNotice?: (message: string) => void;
  /** Host-owned installed payload whose packages must import in place, never write snapshots. */
  readonly immutableRoot?: string;
  /** Delay between the two content reads that prove a build is not in progress. */
  readonly settleMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const HOST_APPROVAL_PREFIX = 'dev-approval-v1:';

export interface HostApprovalMeasurement {
  /** Domain-separated approval identity binding snapshot bytes, dependency graph, and mutable deps. */
  readonly approvalId: string;
  /** Verified content hash of the plugin snapshot directory. */
  readonly snapshotContentHash: string;
  /** Freshly measured output-byte graph digest (plugin + transitive deps). */
  readonly graphRevision: string;
  /** Sorted names of mutable (non-versioned, non-immutable) @agimon-ai/po-* dependencies observed. */
  readonly mutableDependencies: readonly string[];
  /** Always null: mutable dev snapshots never establish compatibility/provenance equivalence. */
  readonly compatibilityRevision: null;
}

export interface PackageUrls {
  /** The URL to import for a resolved entry file. Stable until the package content changes. */
  urlFor(entry: string): Promise<string>;
  /** Only returns a companion URL when both entries were verified in the same snapshot. */
  contractUrls(contract: string, root: string, server: string): Promise<{ contract: string; server?: string }>;
  /** Digest of the payload at the actual import URL, including in-place imports. */
  contentRevisionFor(url: string): Promise<string | null>;
  /** Batch digest computation sharing one dependency inventory/resolution walk across URLs. */
  contentRevisionsFor?(urls: readonly string[], measureOutput?: boolean): Promise<ReadonlyMap<string, string | null>>;
  /** Fresh, uncached host approval measurement for a content-addressed plugin snapshot. */
  measureHostApproval?(url: string): Promise<HostApprovalMeasurement | null>;
  /** Freshly re-measures a snapshot and throws if approval identity is unavailable or changed. */
  verifyHostApproval?(url: string, expectedApprovalId: string): Promise<HostApprovalMeasurement>;
}

/** The stamp fences an in-flight read. It never replaces measured bytes as an approval identity. */
async function packageStamp(root: string, fs: FileSystem) {
  const marker = path.join(root, '.po-publication');
  const text = await fs.readTextFile(marker, BACKGROUND_CONTEXT);
  const revision = !text.ok && text.error.code === 'not_found' ? '' : getOrThrow(text);
  return (await pathExists(fs, marker + '.lock', BACKGROUND_CONTEXT)) ? undefined : revision;
}

export class PackagePublicationError extends FileError {}

export async function packageFence(roots: readonly string[], fs?: FileSystem) {
  const stamps = new Map<string, string>();
  if (fs)
    await Promise.all(
      roots
        .filter((root) => !isVersioned(root))
        .map(async (root) => {
          const stamp = await packageStamp(root, fs);
          if (stamp === undefined)
            throw new PackagePublicationError({
              code: 'not_found',
              message: 'Package publication in progress',
              path: root,
            });
          stamps.set(root, stamp);
        }),
    );
  return stamps;
}

interface PackageState {
  hash: string;
  files: readonly string[];
}

async function findPackageRoot(file: string, fs: FileSystem): Promise<string | undefined> {
  let directory = path.dirname(file);
  for (;;) {
    if (await pathExists(fs, path.join(directory, 'package.json'), BACKGROUND_CONTEXT)) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

const delay = (ms: number) => cliHost.sleep(ms);

// A rebuild can remove dist between composition and discovery, or partway through a snapshot.
export async function waitForBuild<T>(read: () => Promise<T>, sleep = delay, settleMs = SETTLE_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof FileError && error.code === 'not_found') || attempt >= VANISHED_ATTEMPTS) throw error;
      await sleep(settleMs);
    }
  }
}

/** Unlike loose snapshot entries, every selected package entry must have a manifest. */
export async function packageRootOf(entry: string, files: FileSystem): Promise<string> {
  const real = await waitForBuild(async () => getOrThrow(await files.canonicalPath(entry, BACKGROUND_CONTEXT)));
  const root = await findPackageRoot(real, files);
  if (root === undefined) throw new Error(`No package manifest owns ${entry}`);
  return root;
}

function isVersioned(root: string): boolean {
  return VERSIONED_STORES.some((store) => `${root}${path.sep}`.includes(store)) || CATALOG_STORE.test(root);
}

function exportTargets(value: unknown, condition: string | undefined, into: string[]): void {
  if (condition === 'types') return;
  if (typeof value === 'string') {
    if (!value.includes('*')) into.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) exportTargets(item, condition, into);
    return;
  }
  if (typeof value === 'object' && value !== null)
    for (const [key, item] of Object.entries(value)) exportTargets(item, key, into);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Package-relative entry targets the manifest declares for a server-side host. */
function declaredTargets(manifest: Record<string, unknown>): string[] {
  const targets: string[] = [];
  exportTargets(manifest.exports, undefined, targets);
  if (typeof manifest.main === 'string') targets.push(manifest.main);
  const pi = record(manifest.pi);
  if (Array.isArray(pi?.extensions))
    for (const entry of pi.extensions) if (typeof entry === 'string') targets.push(entry);
  const server = record(manifest.poServer);
  if (typeof server?.dist === 'string') targets.push(server.dist);
  const migration = record(server?.migrations)?.dist;
  if (typeof migration === 'string') {
    if (!inside(path.normalize(migration)) || path.normalize(migration).split(path.sep)[0] === 'node_modules')
      throw new Error('Migration entry outside package');
    targets.push(migration);
  }
  const mcp = record(manifest.poMcp);
  if (typeof mcp?.dist === 'string') targets.push(mcp.dist);
  return targets;
}

function inside(relative: string): boolean {
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The files a snapshot carries, package-relative and sorted.
 *
 * A target's whole top-level directory goes with it: bundlers split entries into
 * sibling chunks the entry imports relatively, so copying only the named file would
 * break the import graph. The manifest's `files` entries go too, because a module
 * running from the snapshot reads its shipped resources (`src/prompts`, `README.md`)
 * relative to the snapshot's `package.json`, not the source package.
 */
export async function snapshotFiles(
  root: string,
  entry: string,
  fs: FileSystem = cliHost.files(root),
): Promise<string[]> {
  const manifest = JSON.parse(
    getOrThrow(await fs.readTextFile(path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
  ) as Record<string, unknown>;
  const targets = new Set(
    [...declaredTargets(manifest), path.relative(root, entry)].map((target) => path.normalize(target)),
  );
  const files = new Set<string>(['package.json']);
  const collected = new Set<string>();
  const entries = async (directory: string) =>
    getOrThrow(await (fs.listDirKinds?.(directory, BACKGROUND_CONTEXT) ?? fs.listDir(directory, BACKGROUND_CONTEXT)));
  const collect = async (directory: string): Promise<void> => {
    if (collected.has(directory)) return;
    if (getOrThrow(await fs.canonicalPath(directory, BACKGROUND_CONTEXT)) !== directory)
      throw new Error('Non-canonical package directory: ' + directory);
    collected.add(directory);
    for (const dirent of await entries(directory)) {
      const file = path.join(directory, dirent.name);
      if (dirent.kind === 'directory') {
        if (dirent.name !== 'node_modules') await collect(file);
      } else if (
        (dirent.kind === 'file' || dirent.kind === 'symlink') &&
        !SKIPPED_SUFFIXES.some((suffix) => dirent.name.endsWith(suffix))
      )
        files.add(path.relative(root, file));
    }
  };
  const add = async (relative: string): Promise<void> => {
    const absolute = path.join(root, relative);
    // Each export is checked separately, but siblings share the same directory inventory.
    if (collected.has(absolute)) return;
    const resolved = getOrThrow(await fs.canonicalPath(absolute, BACKGROUND_CONTEXT));
    if (getOrThrow(await fs.fileInfo(resolved, BACKGROUND_CONTEXT)).kind === 'directory') await collect(absolute);
    else files.add(relative);
  };
  for (const target of targets) {
    if (!inside(target) || target.split(path.sep)[0] === 'node_modules') continue;
    if (!(await pathExists(fs, path.join(root, target), BACKGROUND_CONTEXT)))
      throw new FileError({
        code: 'not_found',
        message: `declared entry is missing: ${target}`,
        path: path.join(root, target),
      });
    if (!target.includes(path.sep) && /\.[cm]?js$/u.test(target)) {
      for (const sibling of await entries(root)) {
        if (sibling.kind === 'file' && /\.[cm]?js$/u.test(sibling.name)) files.add(sibling.name);
      }
    }
    await add(target.split(path.sep)[0]!);
  }
  // ponytail: plain `files` paths only; globs and negations are skipped, add a glob matcher if a package needs one.
  const shipped = Array.isArray(manifest.files) ? manifest.files : [];
  for (const item of shipped) {
    if (typeof item !== 'string' || /[*?!]/.test(item)) continue;
    const relative = path.normalize(item);
    if (!inside(relative) || relative.split(path.sep)[0] === 'node_modules') continue;
    if (await pathExists(fs, path.join(root, relative), BACKGROUND_CONTEXT)) await add(relative);
  }
  return [...files].sort();
}

export async function statSignature(
  root: string,
  files: readonly string[],
  fs: FileSystem = cliHost.files(root),
): Promise<string> {
  return (
    await Promise.all(
      files.map(async (file) => {
        const resolved = getOrThrow(await fs.canonicalPath(path.join(root, file), BACKGROUND_CONTEXT));
        const stat = getOrThrow(await fs.fileInfo(resolved, BACKGROUND_CONTEXT));
        return `${file}\0${String(stat.size)}\0${String(stat.mtimeMs)}`;
      }),
    )
  ).join('\n');
}

const textEncoder = new TextEncoder();
function sha256Hex(value: string | Uint8Array): string {
  const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? textEncoder.encode(value) : value);
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
}

async function contentHash(root: string, files: readonly string[], fs: FileSystem): Promise<string> {
  const chunks: Uint8Array[] = [];
  for (const file of files) {
    const absolute = path.join(root, file);
    if (getOrThrow(await fs.canonicalPath(absolute, BACKGROUND_CONTEXT)) !== absolute)
      throw new Error('Non-canonical snapshot file: ' + file);
    const bytes = getOrThrow(await fs.readBinaryFile(absolute, BACKGROUND_CONTEXT));
    chunks.push(textEncoder.encode(JSON.stringify([file.split(path.sep).join('/'), bytes.byteLength])), bytes);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return sha256Hex(combined);
}

/** When this process started; a snapshot written since may belong to a concurrent Po process. */
const PROCESS_STARTED_MS = performance.timeOrigin;
/** `.<hash>.<pid>.<uuid>`: a snapshot another process is still copying. */
const STAGING_PATTERN = /^\.[^.]+\.(\d+)\./;

function processAlive(pid: number): boolean {
  // Keep snapshots when the host cannot establish that their owner exited.
  return cliHost.hostProcess.isProcessAlive?.(pid) ?? true;
}

/**
 * A checkout may still be serving older unpinned snapshots in another named environment.
 * Only reclaim published snapshots whose recorded owners have all exited, or abandoned staging copies.
 */
async function pruneOthers(snapshots: string, keep: string, fs: FileSystem): Promise<void> {
  const entries = await fs.listDir(snapshots, BACKGROUND_CONTEXT);
  if (!entries.ok && entries.error.code === 'not_found') return;
  for (const { name, mtimeMs } of getOrThrow(entries)) {
    if (name === keep || mtimeMs >= PROCESS_STARTED_MS) continue;
    const writer = STAGING_PATTERN.exec(name)?.[1];
    if (writer !== undefined && processAlive(Number(writer))) continue;
    const directory = path.join(snapshots, name);
    const contents = await fs.listDir(directory, BACKGROUND_CONTEXT);
    // If ownership pins cannot be inspected, retain the snapshot and retry on the next prune.
    if (!contents.ok) continue;
    if (writer === undefined) {
      const owners = contents.value.flatMap(({ name }) => {
        const pid = /^\.pin-(\d+)$/u.exec(name)?.[1];
        return pid === undefined ? [] : [Number(pid)];
      });
      if (!owners.length || owners.some(processAlive)) continue;
    }
    getOrThrow(await fs.remove(path.join(snapshots, name), { recursive: true, force: true }, BACKGROUND_CONTEXT));
  }
}

async function publishSnapshot(
  root: string,
  files: readonly string[],
  hash: string,
  target: string,
  fs: FileSystem,
): Promise<boolean> {
  const snapshots = path.dirname(target);
  getOrThrow(await fs.createDir(snapshots, { recursive: true }, BACKGROUND_CONTEXT));
  if (getOrThrow(await fs.canonicalPath(snapshots, BACKGROUND_CONTEXT)) !== snapshots)
    throw new Error('Non-canonical snapshot directory');
  if (!(await pathExists(fs, target, BACKGROUND_CONTEXT))) {
    const staging = path.join(
      snapshots,
      `.${hash}.${String(cliHost.hostProcess.pid)}.${globalThis.crypto.randomUUID()}`,
    );
    try {
      for (const file of files) {
        getOrThrow(await fs.createDir(path.dirname(path.join(staging, file)), { recursive: true }, BACKGROUND_CONTEXT));
        getOrThrow(
          await fs.writeFile(
            path.join(staging, file),
            getOrThrow(await fs.readBinaryFile(path.join(root, file), BACKGROUND_CONTEXT)),
            BACKGROUND_CONTEXT,
          ),
        );
      }
    } catch (error) {
      getOrThrow(await fs.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      throw error;
    }
    if ((await contentHash(staging, files, fs)) !== hash) {
      getOrThrow(await fs.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      return false;
    }
    try {
      getOrThrow(await fs.renameFile(staging, target, BACKGROUND_CONTEXT));
    } catch (error) {
      getOrThrow(await fs.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      if (!(await pathExists(fs, target, BACKGROUND_CONTEXT))) throw error;
    }
  }
  if (getOrThrow(await fs.canonicalPath(target, BACKGROUND_CONTEXT)) !== target)
    throw new Error('Non-canonical snapshot root');
  getOrThrow(
    await fs.createDir(
      path.join(target, '.pin-' + String(cliHost.hostProcess.pid)),
      { recursive: true },
      BACKGROUND_CONTEXT,
    ),
  );
  if ((await contentHash(target, files, fs)) !== hash) throw new Error('Snapshot integrity mismatch');
  return true;
}

/**
 * Maps resolved package entries to import URLs that change only when content changes.
 *
 * Packages under a versioned store or the host's immutable payload import in place:
 * an upgrade has a new process or path. Any other package (repo-local, or npm-installed)
 * is snapshotted by content into `<package>/node_modules/.po-snapshots/<hash>/`, with
 * its `package.json` so a self-import by name resolves to the snapshot, while dependencies still resolve
 * from `<package>/node_modules`. A snapshot is taken only when every declared entry
 * exists and two reads `settleMs` apart agree, so a build in progress is never
 * captured. The first snapshot of a package in this process prunes its older ones;
 * later ones keep them, because live sessions may still lazily import from them.
 */
export function createPackageUrls(options: PackageUrlOptions = {}): PackageUrls {
  const fs = options.files ?? cliHost.files();
  const settleMs = options.settleMs ?? SETTLE_MS;
  const sleep = options.sleep ?? delay;
  const states = new Map<string, PackageState>();
  type Snapshot = { directory: string; files: readonly string[] };
  const pending = new Map<string, Promise<Snapshot>>();
  const revisions = new Map<string, string>();
  let canonicalImmutable: Promise<string | undefined> | undefined;
  const resolvedImmutableRoot = (): Promise<string | undefined> => {
    if (options.immutableRoot === undefined) return Promise.resolve(undefined);
    canonicalImmutable ??= fs
      .canonicalPath(options.immutableRoot, BACKGROUND_CONTEXT)
      .then((result) =>
        result.ok ? result.value : result.error.code === 'not_found' ? undefined : getOrThrow(result),
      );
    return canonicalImmutable;
  };

  const snapshot = async (root: string, entry: string): Promise<Snapshot> => {
    const snapshots = path.join(root, SNAPSHOT_DIRECTORY);
    const previous = states.get(root);
    const readFence = () => packageStamp(root, fs);
    for (let attempt = 0; attempt < STABLE_ATTEMPTS; attempt++) {
      const start = await readFence();
      if (start === undefined) {
        if (previous?.files.includes(path.relative(root, entry))) {
          const directory = path.join(snapshots, previous.hash);
          if ((await contentHash(directory, previous.files, fs)) !== previous.hash)
            throw new Error('Snapshot integrity mismatch');
          return { directory, files: previous.files };
        }
        await sleep(settleMs);
        continue;
      }
      try {
        const files = await snapshotFiles(root, entry, fs);
        const hash = await contentHash(root, files, fs);
        const target = path.join(snapshots, hash);
        if (previous?.hash !== hash) {
          await sleep(settleMs);
          const settled = await snapshotFiles(root, entry, fs);
          if (settled.join('\n') !== files.join('\n') || (await contentHash(root, settled, fs)) !== hash) continue;
        }
        if (!(await publishSnapshot(root, files, hash, target, fs))) continue;
        if (!previous) await pruneOthers(snapshots, hash, fs);
        if (start !== (await readFence())) continue;
        if (states.get(root) === previous) states.set(root, { hash, files });
        return { directory: target, files };
      } catch (error) {
        if (start === (await readFence())) throw error;
      }
    }
    throw new Error(`package content kept changing while it was read: ${root}`);
  };

  const pathFor = async (
    entry: string,
    companion?: { root: string; server: string },
  ): Promise<{ file: string; paired?: string }> => {
    const real = getOrThrow(await fs.canonicalPath(entry, BACKGROUND_CONTEXT));
    const immutable = await resolvedImmutableRoot();
    const immutablePrefix = immutable === undefined ? undefined : path.join(immutable, path.sep);
    if (immutablePrefix !== undefined && real.startsWith(immutablePrefix)) return { file: real };
    const root = await findPackageRoot(real, fs);
    // A file no package owns (a loose entry) has nothing to snapshot.
    if (root === undefined || isVersioned(root)) return { file: real };
    const relative = path.relative(root, real);
    if (relative.split(path.sep)[0] === 'node_modules') return { file: real };
    const key = `${root}\0${relative}`;
    let running = pending.get(key);
    if (!running) {
      running = snapshot(root, real).finally(() => pending.delete(key));
      pending.set(key, running);
    }
    const { directory, files } = await running;
    const file = path.join(directory, relative);
    if (!companion || companion.root !== root) return { file };
    // Pair only canonical entries in the same output tree. A nested package owns its own snapshot.
    const sibling = path.relative(root, companion.server);
    if (
      !inside(sibling) ||
      path.join(root, sibling) !== companion.server ||
      sibling.split(path.sep)[0] !== relative.split(path.sep)[0] ||
      !files.includes(sibling)
    )
      return { file };
    for (let dir = path.dirname(sibling); dir !== '.'; dir = path.dirname(dir)) {
      if (files.includes(path.join(dir, 'package.json'))) return { file };
    }
    return { file, paired: path.join(directory, sibling) };
  };

  let reportedMutable = false;
  interface RevisionBatch {
    readonly dependencyPayloads: Map<string, Promise<RuntimePackageContent>>;
    readonly resolutions: Map<string, Promise<RuntimePackageContent | 'platform' | null>>;
    readonly cache: PackageContentRevisionCache;
    readonly immutable: string | undefined;
    readonly allowMutablePo: boolean;
    readonly mutableDependencies: Set<string>;
  }

  const createRevisionBatch = async (allowMutablePo = false): Promise<RevisionBatch> => ({
    dependencyPayloads: new Map(),
    resolutions: new Map(),
    cache: { nodes: new Map() },
    immutable: await resolvedImmutableRoot(),
    allowMutablePo,
    mutableDependencies: new Set(),
  });

  const computeContentRevision = async (
    url: string,
    batch: RevisionBatch,
    measureOutput = false,
    verifiedSnapshot?: { root: string; inventory: readonly string[] },
  ): Promise<string | null> => {
    const cached = measureOutput || batch.allowMutablePo ? undefined : revisions.get(url);
    if (cached !== undefined) return cached;
    try {
      const entry = fileURLToPath(url);
      const root = verifiedSnapshot?.root ?? (await findPackageRoot(entry, fs));
      if (root === undefined) return null;
      const payload = { root, files: verifiedSnapshot?.inventory ?? (await snapshotFiles(root, entry, fs)) };
      // Deduplicate cycles by actual resolved root. A dependency resolving back to
      // mutable source does not import the snapshot used by this walk's entry.
      const resolveFrom = async (
        name: string,
        from: RuntimePackageContent,
      ): Promise<RuntimePackageContent | 'platform' | null> => {
        if (cliHost.moduleLoader.builtinModules.includes(name) || name.startsWith('node:')) return 'platform';
        for (const directory of nodeModulesPaths(from.root)) {
          const manifest = path.join(directory, name, 'package.json');
          if (!(await pathExists(fs, manifest, BACKGROUND_CONTEXT))) continue;
          const resolvedRoot = getOrThrow(await fs.canonicalPath(path.dirname(manifest), BACKGROUND_CONTEXT));
          const isPoPackage = name.startsWith('@agimon-ai/po-');
          if (isPoPackage) {
            // Node caches dependency imports in place. Mutable dependency bytes on
            // disk cannot prove what an earlier session already imported. Throw
            // because null would treat a present optional dependency as absent.
            if (
              !isVersioned(resolvedRoot) &&
              !(batch.immutable && resolvedRoot.startsWith(`${batch.immutable}${path.sep}`))
            ) {
              if (batch.allowMutablePo) {
                batch.mutableDependencies.add(name);
              } else {
                const reason = /^@agimon-ai\/po-[a-z0-9-]{1,80}$/u.test(name)
                  ? 'mutable dependency ' + name
                  : 'mutable Po dependency';
                if (!reportedMutable) {
                  reportedMutable = true;
                  options.onNotice?.(
                    'Cannot verify package revisions for mutable dependencies (first: ' +
                      reason +
                      '). Further mutable dependency warnings suppressed.',
                  );
                }
                throw new Error(reason);
              }
            }
          }
          if (!isPoPackage) return { root: resolvedRoot };
          let pendingPayload = batch.dependencyPayloads.get(resolvedRoot);
          if (pendingPayload === undefined) {
            pendingPayload = snapshotFiles(resolvedRoot, path.join(resolvedRoot, 'package.json'), fs).then((files) => ({
              root: resolvedRoot,
              files,
            }));
            batch.dependencyPayloads.set(resolvedRoot, pendingPayload);
          }
          return pendingPayload;
        }
        return null;
      };
      const revision = await packageContentRevision({
        files: fs,
        root: payload,
        cache: batch.cache,
        measureOutput,
        resolveDependency: async (name, from) => {
          if (cliHost.moduleLoader.builtinModules.includes(name) || name.startsWith('node:')) return 'platform';
          const key = `${from.root}\0${name}`;
          let pendingResolution = batch.resolutions.get(key);
          if (pendingResolution === undefined) {
            pendingResolution = resolveFrom(name, from);
            batch.resolutions.set(key, pendingResolution);
          }
          return pendingResolution;
        },
      });
      // Import URLs name immutable payloads; unknown provenance can be retried.
      if (revision !== null && !measureOutput && !batch.allowMutablePo) revisions.set(url, revision);
      return revision;
    } catch (error) {
      // Report the failure category without exposing URL credentials or manifest contents.
      const reason =
        error instanceof FileError ? error.code : error instanceof TypeError ? 'TypeError' : 'unknown error';
      options.onNotice?.(`Package content revision unavailable (${reason}); cannot verify provenance.`);
      return null;
    }
  };

  return {
    urlFor: async (entry) => pathToFileURL((await waitForBuild(() => pathFor(entry), sleep, settleMs)).file).href,
    contractUrls: async (contract, root, server) => {
      const { file, paired } = await waitForBuild(() => pathFor(contract, { root, server }), sleep, settleMs);
      return { contract: pathToFileURL(file).href, ...(paired && { server: pathToFileURL(paired).href }) };
    },
    contentRevisionFor: async (url) => {
      const cached = revisions.get(url);
      if (cached !== undefined) return cached;
      return computeContentRevision(url, await createRevisionBatch());
    },
    contentRevisionsFor: async (urls, measureOutput = false) => {
      const unique = [...new Set(urls)];
      const batch = await createRevisionBatch();
      const pairs = await Promise.all(
        unique.map(async (url) => [url, await computeContentRevision(url, batch, measureOutput)] as const),
      );
      return new Map(pairs);
    },
    measureHostApproval: async (url) => {
      if (!snapshotRootOf(url)) return null;
      try {
        const verified = await verifySnapshot(url, fs);
        const batch = await createRevisionBatch(true);
        const graphRevision = await computeContentRevision(url, batch, true, verified);
        if (graphRevision === null) return null;
        const mutableDependencies = [...batch.mutableDependencies].sort();
        const digest = sha256Hex(
          JSON.stringify({
            recipe: 'po-host-approval-v1',
            snapshotContentHash: verified.snapshotContentHash,
            graphRevision,
            mutableDependencies,
          }),
        );
        return {
          approvalId: `${HOST_APPROVAL_PREFIX}${digest}`,
          snapshotContentHash: verified.snapshotContentHash,
          graphRevision,
          mutableDependencies,
          compatibilityRevision: null,
        };
      } catch (error) {
        const reason =
          error instanceof FileError ? error.code : error instanceof TypeError ? 'TypeError' : 'unknown error';
        options.onNotice?.(`Host approval measurement unavailable (${reason}); cannot verify snapshot.`);
        return null;
      }
    },
    verifyHostApproval: async (url, expectedApprovalId) => {
      if (!expectedApprovalId.startsWith(HOST_APPROVAL_PREFIX)) throw new Error('Invalid host approval identity');
      if (!snapshotRootOf(url)) throw new Error('Expected a content-addressed package URL');
      const verified = await verifySnapshot(url, fs);
      const batch = await createRevisionBatch(true);
      const graphRevision = await computeContentRevision(url, batch, true, verified);
      if (graphRevision === null) throw new Error('Host approval measurement unavailable');
      const mutableDependencies = [...batch.mutableDependencies].sort();
      const digest = sha256Hex(
        JSON.stringify({
          recipe: 'po-host-approval-v1',
          snapshotContentHash: verified.snapshotContentHash,
          graphRevision,
          mutableDependencies,
        }),
      );
      const approvalId = `${HOST_APPROVAL_PREFIX}${digest}`;
      if (approvalId !== expectedApprovalId) throw new Error('Host approval identity mismatch');
      return {
        approvalId,
        snapshotContentHash: verified.snapshotContentHash,
        graphRevision,
        mutableDependencies,
        compatibilityRevision: null,
      };
    },
  };
}

export function snapshotRootOf(url: string): string | undefined {
  if (!url.startsWith('file:')) return undefined;
  const file = fileURLToPath(url);
  const marker = path.sep + SNAPSHOT_DIRECTORY + path.sep;
  const index = file.lastIndexOf(marker);
  if (index < 0) return undefined;
  const start = index + marker.length;
  const name = file.slice(start).split(path.sep)[0]!;
  return /^[a-f0-9]{64}(?:-retry-[a-f0-9]+)?$/u.test(name) ? file.slice(0, start) + name : undefined;
}

interface BuildIdentity {
  readonly contentRevision?: string | null;
  readonly snapshotContentHash?: string | null;
  readonly moduleUrl: string;
}

/** Structural equality is not evidence of compatibility or authorization. */
export function effectiveBuildIdentity(build: BuildIdentity): string {
  const root = snapshotRootOf(build.moduleUrl);
  return (
    build.contentRevision ?? build.snapshotContentHash ?? (root ? path.basename(root).slice(0, 64) : build.moduleUrl)
  );
}

export function approvalContentRevision(build: BuildIdentity): string | null {
  return build.contentRevision ?? null;
}

export function classifyRuntimeChange(name: string, mutableUnbundled = false): 'restart-required' | 'reload' {
  return ['effect', '@agimon-ai/po-core', '@agimon-ai/po-contract', '@agimon-ai/po-di'].includes(name) ||
    (mutableUnbundled && name.startsWith('@agimon-ai/po-'))
    ? 'restart-required'
    : 'reload';
}

/** Migration bundles may reference only these host-owned external contracts. */
async function trustedExternal(request: string, from: string, files: FileSystem): Promise<string> {
  if (request !== '@agimon-ai/po-core/pluginAbi') throw new Error('Unresolved executable import: ' + request);
  const owner = await packageRootOf(from, files);
  const manifest = record(
    JSON.parse(getOrThrow(await files.readTextFile(path.join(owner, 'package.json'), BACKGROUND_CONTEXT))),
  );
  if (manifest?.name === request.split('/').slice(0, 2).join('/'))
    throw new Error('Shadowed host executable: ' + request);
  const host = findPackageManifest(request, new URL(import.meta.url));
  const local = findPackageManifest(request, pathToFileURL(from));
  if (!host || !local) throw new Error('Unresolved executable import: ' + request);
  const canonical = async (file: string) => getOrThrow(await files.canonicalPath(file, BACKGROUND_CONTEXT));
  const hostRoot = await canonical(path.dirname(host));
  const entry = await canonical(fileURLToPath(import.meta.resolve(request)));
  if (
    (await canonical(path.dirname(local))) !== hostRoot ||
    !inside(path.relative(hostRoot, entry)) ||
    cliHost.moduleLoader.resolve(request, pathToFileURL(from)) !==
      cliHost.moduleLoader.resolve(request, new URL(import.meta.url))
  )
    throw new Error('Shadowed host executable: ' + request);
  return hashExecutableClosure(entry, hostRoot, files);
}

/** Verify the content address independently of any cached compatibility revision. */
export async function verifySnapshot(url: string, files: FileSystem = cliHost.files()) {
  const root = snapshotRootOf(url);
  if (!root) throw new Error('Expected a content-addressed package URL');
  const inventory = await snapshotFiles(root, fileURLToPath(url), files);
  const snapshotContentHash = await contentHash(root, inventory, files);
  if (snapshotContentHash !== path.basename(root).slice(0, 64)) throw new Error('Snapshot integrity mismatch');
  return { root, snapshotContentHash, inventory };
}

/**
 * What an executable may import from outside its own package. `host` is for migrations: only host-owned contracts, hashed
 * too. `package` is for database models, which are as trusted as the server module beside them and use the same
 * dependencies. It records where each one resolves, so it cannot be swapped between the check and the import.
 */
export type ExecutableExternals = 'host' | 'package';

/** Hash only canonical executable bytes, never execute modules while discovering edges. */
export async function executableGraphSha256(
  url: string,
  files: FileSystem = cliHost.files(),
  externals: ExecutableExternals = 'host',
): Promise<string> {
  const entry = fileURLToPath(url);
  const snapshot = snapshotRootOf(url);
  const root = snapshot ?? (await packageRootOf(entry, files));
  const inventory = snapshot ? (await verifySnapshot(url, files)).inventory : await snapshotFiles(root, entry, files);
  return hashExecutableClosure(entry, root, files, inventory, externals);
}

// Only cache syntax, never resolved paths, file reads, or authorization decisions.
const executableImports = new Map<string, readonly string[]>();

// Host contracts live outside the snapshot. Walk their canonical relative imports too,
// with restart-only Effect and host contract singletons as the platform boundary.
async function hashExecutableClosure(
  entry: string,
  root: string,
  files: FileSystem,
  inventory?: readonly string[],
  externals: ExecutableExternals = 'host',
): Promise<string> {
  const { parseSync, Visitor } = await import('rolldown/utils');
  const graph = new Map<string, string>();
  // Reuse the fixed host reference only within this verification. Each importer still resolves independently.
  const hostReferences = new Map<string, string>();
  const visit = async (file: string): Promise<void> => {
    const relative = path.relative(root, file);
    if (
      !inside(relative) ||
      (inventory && !inventory.includes(relative)) ||
      getOrThrow(await files.canonicalPath(file, BACKGROUND_CONTEXT)) !== file
    )
      throw new Error('Unresolved or non-canonical executable: ' + relative);
    if (graph.has(relative)) return;
    const bytes = getOrThrow(await files.readBinaryFile(file, BACKGROUND_CONTEXT));
    const digest = sha256Hex(bytes);
    graph.set(relative, digest);
    if (file.endsWith('.json')) return;
    if (!/\.[cm]?js$/u.test(file)) throw new Error('Unsupported executable: ' + relative);
    const key = path.extname(file) + digest;
    let imports = executableImports.get(key);
    if (!imports) {
      const parsed = parseSync(file, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (parsed.errors.length) throw new Error('Invalid executable: ' + relative);
      const requests = new Set(parsed.module.staticImports.map((item) => item.moduleRequest.value));
      for (const item of parsed.module.staticExports)
        for (const binding of item.entries) if (binding.moduleRequest) requests.add(binding.moduleRequest.value);
      new Visitor({
        ImportExpression(node) {
          if (node.source.type !== 'Literal' || typeof node.source.value !== 'string')
            throw new Error('Unresolved dynamic import');
          requests.add(node.source.value);
        },
        Identifier(node) {
          // Even a literal require can be shadowed, passed as a value or rebound.
          if (['require', 'createRequire', 'getBuiltinModule', 'eval', 'Function'].includes(node.name))
            throw new Error('Unresolved executable loader: ' + node.name);
        },
        MemberExpression(node) {
          if (
            node.computed &&
            node.property.type === 'Literal' &&
            ['require', 'createRequire', 'getBuiltinModule'].includes(String(node.property.value))
          )
            throw new Error('Unresolved executable loader');
        },
      }).visit(parsed.program);
      imports = [...requests];
      if (bytes.length <= 256 * 1024) {
        if (executableImports.size >= 256) executableImports.delete(executableImports.keys().next().value!);
        executableImports.set(key, imports);
      }
    }
    for (const request of imports) {
      if (request === 'module' || request === 'node:module')
        throw new Error('Unresolved executable loader: ' + request);
      if (cliHost.moduleLoader.isBuiltin(request)) continue;
      if (
        !inventory &&
        (request === 'effect' ||
          request === '@agimon-ai/po-contract/serverContract' ||
          request === '@agimon-ai/po-contract/db')
      ) {
        let reference = hostReferences.get(request);
        if (reference === undefined) {
          reference = cliHost.moduleLoader.resolve(request, new URL(import.meta.url));
          hostReferences.set(request, reference);
        }
        if (cliHost.moduleLoader.resolve(request, pathToFileURL(file)) !== reference)
          throw new Error('Shadowed host executable: ' + request);
        continue;
      }
      if (!request.startsWith('./') && !request.startsWith('../')) {
        if (!inventory) throw new Error('Unresolved host executable: ' + request);
        if (externals === 'package') {
          graph.set('external:' + request, cliHost.moduleLoader.resolve(request, pathToFileURL(file)));
          continue;
        }
        graph.set('external:' + request, await trustedExternal(request, file, files));
        continue;
      }
      await visit(fileURLToPath(new URL(request, pathToFileURL(file))));
    }
  };
  if (!inventory) await visit(path.join(root, 'package.json'));
  await visit(entry);
  // Preserve the original tuple string ordering, independent of the host locale.
  const ordered = [...graph].sort((a, b) => {
    const left = a.join(',');
    const right = b.join(',');
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return sha256Hex(JSON.stringify([path.relative(root, entry), ordered]));
}

export async function verifyExecutableGraph(
  url: string,
  expectedSha256: string,
  files?: FileSystem,
  externals?: ExecutableExternals,
): Promise<void> {
  if ((await executableGraphSha256(url, files, externals)) !== expectedSha256)
    throw new Error('Executable graph integrity mismatch');
}

/** A query on just the entry cannot evict a failed relative import from Node's module cache. */
async function retrySnapshotUrl(url: string, fs: FileSystem): Promise<string> {
  const root = snapshotRootOf(url);
  if (!root) throw new Error('Cannot retry an in-place module; restart-required');
  const entry = fileURLToPath(url);
  const files = await snapshotFiles(root, entry, fs);
  const hash = path.basename(root).slice(0, 64);
  const retry = path.join(path.dirname(root), hash + '-retry-' + Hex.encode(cliHost.hostCrypto.randomBytes(12)));
  if (!(await publishSnapshot(root, files, hash, retry, fs))) throw new Error('Snapshot integrity mismatch');
  return pathToFileURL(path.join(retry, path.relative(root, entry))).href;
}

/** Wrap inside createLiveModuleCache so its rejection handler also evicts a hung import. */
export function createSnapshotImporter(
  importer: (url: string) => Promise<unknown> = (url) => import(url),
  timeoutMs = 30_000,
  files: FileSystem = cliHost.files(),
): (url: string) => Promise<unknown> {
  const failed = new Set<string>();
  return async (url) => {
    const target = failed.has(url) ? await retrySnapshotUrl(url, files) : url;
    if (target === url && snapshotRootOf(url)) await verifySnapshot(url, files);
    try {
      const outcome = await cliHost.run(
        Effect.tryPromise({
          try: () => importer(target),
          catch: (cause) => new PackageImportFailure({ cause }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.fail(new PackageImportTimeoutFailure({ message: 'Package import timed out' })),
          }),
          Effect.result,
        ),
      );
      if (Result.isFailure(outcome)) {
        throw outcome.failure._tag === 'PackageImportTimeoutFailure'
          ? new Error(outcome.failure.message)
          : outcome.failure.cause;
      }
      failed.delete(url);
      return outcome.success;
    } catch (error) {
      if (snapshotRootOf(url)) {
        failed.add(url);
        if (failed.size > 256) failed.delete(failed.values().next().value!);
      }
      throw error;
    }
  };
}
