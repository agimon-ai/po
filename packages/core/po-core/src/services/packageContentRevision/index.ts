import { type FileSystem, getOrThrow } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

export interface RuntimePackageContent {
  /** Host-local cycle/deduplication key. Never included in the digest. */
  readonly root: string;
  /** Package-relative implementation/resource files. Required for every Po package. */
  readonly files?: readonly string[];
  /** Build composition imports current universal source rather than distribution output. */
  readonly source?: true;
}

export interface PackageContentRevisionCache {
  readonly nodes: Map<string, Promise<unknown>>;
}

export interface PackageContentRevisionOptions {
  readonly files: FileSystem;
  readonly root: RuntimePackageContent;
  readonly resolveDependency: (
    name: string,
    from: RuntimePackageContent,
  ) => Promise<RuntimePackageContent | 'platform' | null>;
  /** Optional batch-scoped cache for verified node metadata across walks in the same snapshot. */
  readonly cache?: PackageContentRevisionCache;
  /** Trust pins measure emitted bytes, not the build's self-declared universal source revision. */
  readonly measureOutput?: boolean;
}

const isNativePlatformPackage = (name: string) =>
  /^@agimon-ai\/po-runner-(rmux|rtk)-(darwin|linux)-(arm64|x64)$/.test(name);
/** Authored as `workspace:<workspaceRange>` when present, else `published`; the artifact never holds the prefix. */
type PlatformRequirements = Readonly<Record<string, { readonly workspaceRange?: string; readonly published: string }>>;
// Built at runtime, so shipped code carries no quoted workspace protocol string.
const WORKSPACE_PROTOCOL = 'workspace';

const relativeName = (file: string) => file.replaceAll('\\', '/');
const join = (root: string, file: string) => `${root.replace(/[\\/]$/, '')}/${file}`;

/** The snapshot recipe: sorted normalized relative names, NUL, bytes, NUL; SHA-256/128. */
export async function packageFileContentHash(
  root: string,
  files: readonly string[],
  fs: FileSystem,
  portableManifest = false,
  platformRequirements: PlatformRequirements = {},
): Promise<string> {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (const file of [...new Set(files.map(relativeName))].sort()) {
    if (!file || file.startsWith('/') || file.split('/').some((part) => part === '..') || /^[a-z]:/i.test(file))
      throw new Error('Package content names must be package-relative');
    chunks.push(encoder.encode(`${file}\0`));
    const bytes = getOrThrow(await fs.readBinaryFile(join(root, file), BACKGROUND_CONTEXT));
    chunks.push(
      portableManifest && file === 'package.json'
        ? encoder.encode(portableManifestContent(JSON.parse(new TextDecoder().decode(bytes)), platformRequirements))
        : bytes,
    );
    chunks.push(new Uint8Array([0]));
  }
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

interface CachedNodeEntry {
  readonly manifest: {
    readonly name?: string;
    readonly version?: string;
    readonly dependencies?: Record<string, string>;
    readonly optionalDependencies?: Record<string, string>;
    readonly peerDependencies?: Record<string, string>;
    readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  readonly content: string | null;
}

async function readVerifiedNode(
  current: RuntimePackageContent,
  isRoot: boolean,
  files: FileSystem,
  cache?: PackageContentRevisionCache,
  measureOutput = false,
): Promise<CachedNodeEntry | null> {
  const load = async (): Promise<CachedNodeEntry | null> => {
    const manifest = JSON.parse(
      getOrThrow(await files.readTextFile(join(current.root, 'package.json'), BACKGROUND_CONTEXT)),
    ) as CachedNodeEntry['manifest'];
    if (!manifest.name || !manifest.version || /^(workspace:|file:|link:)/.test(manifest.version)) return null;
    const isPo = manifest.name.startsWith('@agimon-ai/po-');
    if ((isRoot || isPo) && !current.source && !current.files?.length) return null;
    const content =
      isRoot || isPo
        ? measureOutput && current.files
          ? await packageFileContentHash(current.root, current.files, files)
          : await verifiedPackageSourceRevision(current, files)
        : null;
    if ((isRoot || isPo) && content === null) return null;
    return { manifest, content };
  };
  if (cache === undefined) return load();
  const key = `${measureOutput ? 1 : 0}\0${current.root}\0${isRoot ? '1' : '0'}\0${current.source ? 's' : 'o'}`;
  let pending = cache.nodes.get(key) as Promise<CachedNodeEntry | null> | undefined;
  if (pending === undefined) {
    pending = load();
    cache.nodes.set(key, pending);
  }
  return pending;
}

/**
 * Path-free, cycle-safe runtime graph. Po implementations carry verified universal source provenance; published
 * non-Po dependencies carry actual resolved name/version metadata (not byte integrity).
 * Missing required resolution, Po payload or manifest fails closed.
 * This is metadata identity, not proof of behavior or a compatibility authorization.
 */
export async function packageContentRevision(options: PackageContentRevisionOptions): Promise<string | null> {
  try {
    const queue = [options.root];
    const indices = new Map([[options.root.root, 0]]);
    const nodes: unknown[] = [];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index]!;
      const verified = await readVerifiedNode(
        current,
        index === 0,
        options.files,
        options.cache,
        options.measureOutput,
      );
      if (verified === null) return null;
      const { manifest, content } = verified;
      const dependencies = { ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies };
      const dependencyNames = Object.keys(dependencies).sort();
      const resolvedDependencies = await Promise.all(
        dependencyNames.map((name) =>
          isNativePlatformPackage(name)
            ? Promise.resolve('platform' as const)
            : options.resolveDependency(name, current),
        ),
      );
      const edges: [string, number | 'platform' | null][] = [];
      for (let depIndex = 0; depIndex < dependencyNames.length; depIndex++) {
        const name = dependencyNames[depIndex]!;
        const resolved = resolvedDependencies[depIndex]!;
        if (resolved === 'platform') {
          edges.push([name, 'platform']);
          continue;
        }
        if (!resolved) {
          const optional =
            Object.hasOwn(manifest.optionalDependencies ?? {}, name) ||
            (!Object.hasOwn(manifest.dependencies ?? {}, name) && manifest.peerDependenciesMeta?.[name]?.optional);
          if (!optional) return null;
          edges.push([name, null]);
          continue;
        }
        let target = indices.get(resolved.root);
        if (target === undefined) {
          target = queue.length;
          indices.set(resolved.root, target);
          queue.push(resolved);
        }
        edges.push([name, target]);
      }
      nodes.push({
        name: manifest.name,
        version: manifest.version,
        content,
        dependencies: edges,
      });
    }
    const bytes = new TextEncoder().encode(JSON.stringify({ recipe: 1, nodes }));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    // A graph with unreadable/unresolved implementation metadata cannot establish identity.
    return null;
  }
}

export const PACKAGE_CONTENT_PROVENANCE = 'dist/po-runtime-identity.json';
const SKIPPED_CONTENT_SUFFIXES = ['.map', '.d.ts', '.d.mts', '.d.cts', '.tsbuildinfo'];
const SKIPPED_SOURCE_PATTERN = /\.(?:story|stories|fixtures?)\.[cm]?[jt]sx?$/u;

/** Same source inventory as the standalone Node build emitter, including .edge variants. */
export async function packageSourceFiles(root: string, fs: FileSystem): Promise<string[]> {
  const manifest = JSON.parse(getOrThrow(await fs.readTextFile(join(root, 'package.json'), BACKGROUND_CONTEXT))) as {
    files?: unknown;
  };
  const shipped = Array.isArray(manifest.files)
    ? manifest.files.filter((file): file is string => typeof file === 'string')
    : [];
  return [
    'package.json',
    ...(
      await packageContentFiles(
        root,
        [
          'src',
          'generated',
          'templates',
          'tsdown.config.ts',
          'runtimeEntries.json',
          ...shipped.filter((file) => !file.replace(/^\.\//, '').startsWith('dist')),
        ],
        fs,
      )
    ).filter((file) => !SKIPPED_SOURCE_PATTERN.test(file)),
  ].sort();
}

/** Inventory used by provenance emission/verification, excluding its own artifact and publish-rewritten manifest. */
export async function packageContentFiles(root: string, targets: readonly string[], fs: FileSystem): Promise<string[]> {
  const files = new Set<string>();
  const visit = async (relative: string): Promise<void> => {
    if (
      relative === PACKAGE_CONTENT_PROVENANCE ||
      relative === 'package.json' ||
      relative.split('/').includes('node_modules')
    )
      return;
    const absolute = join(root, relative);
    const info = await fs.fileInfo(absolute, BACKGROUND_CONTEXT);
    if (!info.ok && info.error.code === 'not_found') return;
    if (getOrThrow(info).kind === 'directory') {
      for (const entry of getOrThrow(await fs.listDir(absolute, BACKGROUND_CONTEXT)))
        await visit(`${relative}/${entry.name}`);
    } else if (!SKIPPED_CONTENT_SUFFIXES.some((suffix) => relative.endsWith(suffix))) files.add(relative);
  };
  for (const target of targets) {
    const relative = relativeName(target).replace(/^\.\//, '').replace(/\/$/, '');
    if (!relative || relative.startsWith('/') || /[*?!]/.test(relative) || relative.split('/').includes('..')) continue;
    await visit(relative);
  }
  return [...files].sort();
}

/** Unknown/stale provenance cannot assert source/output equivalence. */
export async function verifiedPackageSourceRevision(
  payload: RuntimePackageContent,
  fs: FileSystem,
): Promise<string | null> {
  try {
    const artifact = JSON.parse(
      getOrThrow(await fs.readTextFile(join(payload.root, PACKAGE_CONTENT_PROVENANCE), BACKGROUND_CONTEXT)),
    ) as {
      version?: number;
      sourceFiles?: unknown;
      outputFiles?: unknown;
      sourceRevision?: string;
      outputRevision?: string;
      manifestRevision?: string;
      platformRequirements?: PlatformRequirements;
    };
    if (
      artifact.version !== 1 ||
      !artifact.sourceRevision ||
      !/^[a-f0-9]{32}$/.test(artifact.sourceRevision) ||
      !artifact.outputRevision ||
      !/^[a-f0-9]{32}$/.test(artifact.outputRevision)
    )
      return null;
    if (
      artifact.manifestRevision !==
      (await packageFileContentHash(payload.root, ['package.json'], fs, true, artifact.platformRequirements))
    )
      return null;
    const declared = payload.source ? artifact.sourceFiles : artifact.outputFiles;
    if (!Array.isArray(declared) || declared.length === 0 || !declared.every((file) => typeof file === 'string'))
      return null;
    const actual = payload.source
      ? await packageSourceFiles(payload.root, fs)
      : [
          ...new Set(
            (payload.files ?? [])
              .map(relativeName)
              .filter((file) => file !== PACKAGE_CONTENT_PROVENANCE && file !== 'package.json'),
          ),
        ].sort();
    if (JSON.stringify(actual) !== JSON.stringify(declared)) return null;
    const hash = await packageFileContentHash(payload.root, actual, fs, payload.source, artifact.platformRequirements);
    return hash === (payload.source ? artifact.sourceRevision : artifact.outputRevision)
      ? artifact.sourceRevision
      : null;
  } catch {
    // Missing, unreadable or tampered provenance is explicitly incomplete identity.
    return null;
  }
}

/** Preserve manifest runtime semantics while ignoring publication's workspace-range rewrite. */
function portableManifestContent(value: Record<string, unknown>, platformRequirements: PlatformRequirements): string {
  const normalized = { ...value };
  delete normalized.devDependencies;
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = normalized[key];
    if (entries && typeof entries === 'object')
      normalized[key] = Object.fromEntries(
        Object.keys(entries)
          .sort()
          .map((name) => {
            const declared = (entries as Record<string, unknown>)[name];
            const requirement = platformRequirements[name];
            const authored =
              requirement?.workspaceRange === undefined
                ? requirement?.published
                : `${WORKSPACE_PROTOCOL}:${requirement.workspaceRange}`;
            return [
              name,
              isNativePlatformPackage(name)
                ? requirement && (declared === authored || declared === requirement.published)
                  ? authored
                  : declared
                : '<resolved>',
            ];
          }),
      );
  }
  // Preserve nested condition-map order: exports/imports key order affects resolution.
  return JSON.stringify(
    Object.fromEntries(Object.entries(normalized).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
}
