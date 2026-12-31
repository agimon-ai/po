import {
  marketplaceSnapshotEntries,
  marketplaceSnapshotPath,
  readHostMarketplaceOrigin,
} from '@agimon-ai/po-config/domains';
import { pluginCatalogSchema } from '@agimon-ai/po-core/apiContracts';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import {
  exactPackageVersion,
  marketplaceOrigin,
  npmPackageName,
  readBoundedBody,
  sha512Integrity,
} from '@agimon-ai/po-core/verifiedArchive';
import { Schema } from 'effect';

import { path } from '../../bin/hostBootstrap';
import { configuredCatalogPath, readCuratedCatalog } from '../layerPackageInstaller';

// Provenance cannot be supplied by JSON, a package manifest, or an installation request.
const baseCatalogs = new WeakMap<object, ReadonlySet<string>>();
/** Display provenance only. This never grants authority to resolve or install a package. */
export const isBaseCatalogLayer = (catalog: object, id: string): boolean => baseCatalogs.get(catalog)?.has(id) === true;
const registries = new WeakMap<object, ReadonlyMap<string, string>>();
const localCatalogs = new WeakMap<object, { manifestPath: string; layers: ReadonlySet<string> }>();
export const marketplaceRegistryForLayer = (catalog: unknown, id: string): string | undefined =>
  catalog !== null && typeof catalog === 'object' ? registries.get(catalog)?.get(id) : undefined;
export const marketplaceLocalCatalogForLayer = (catalog: unknown, id: string): string | undefined => {
  if (catalog === null || typeof catalog !== 'object') return undefined;
  const entry = localCatalogs.get(catalog);
  return entry?.layers.has(id) ? entry.manifestPath : undefined;
};
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Strictly normalize the remotely admitted document before it can affect discovery or installation. */
export function parseMarketplaceDocument(value: unknown) {
  if (!record(value) || value.version !== 1 || !record(value.marketplace) || !Array.isArray(value.marketplace.plugins))
    throw new Error('Invalid public marketplace document.');
  const pluginCatalog = Schema.decodeUnknownSync(pluginCatalogSchema)(value.pluginCatalog);
  const seen = new Set<string>();
  for (const layer of pluginCatalog.layers) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(layer.id) || seen.has(layer.id) || !layer.packages.length)
      throw new Error('Invalid or duplicate marketplace layer.');
    seen.add(layer.id);
    layer.tier = 'plugin';
    const members = new Set<string>();
    for (const member of layer.packages) {
      if (
        !member.name ||
        member.name.length > 214 ||
        !npmPackageName.test(member.name) ||
        !member.version ||
        !exactPackageVersion.test(member.version) ||
        !member.integrity ||
        !sha512Integrity.test(member.integrity) ||
        members.has(member.name)
      )
        throw new Error('Marketplace packages require unique names, exact versions and SHA-512 pins.');
      members.add(member.name);
    }
  }
  const marketplaceName = value.marketplace.name;
  if (typeof marketplaceName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(marketplaceName))
    throw new Error('Invalid marketplace name.');
  const agentIds = new Set<string>();
  const plugins = value.marketplace.plugins.map((entry) => {
    if (
      !record(entry) ||
      typeof entry.name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(entry.name) ||
      agentIds.has(entry.name) ||
      !record(entry.source)
    )
      throw new Error('Invalid marketplace agent entry.');
    agentIds.add(entry.name);
    const source = entry.source;
    if (
      source.source !== 'npm' ||
      typeof source.package !== 'string' ||
      source.package.length > 214 ||
      !npmPackageName.test(source.package) ||
      typeof source.version !== 'string' ||
      !exactPackageVersion.test(source.version) ||
      typeof source.integrity !== 'string' ||
      !sha512Integrity.test(source.integrity)
    )
      throw new Error('Marketplace agents require a pinned npm source.');
    if (source.registry !== undefined) throw new Error('A marketplace cannot choose its registry.');
    if (entry.description !== undefined && typeof entry.description !== 'string')
      throw new Error('Invalid agent description.');
    return {
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      source: { source: 'npm', package: source.package, version: source.version, integrity: source.integrity },
    };
  });
  return {
    version: 1,
    pluginCatalog: { ...pluginCatalog, packageTiers: {} },
    marketplace: { name: marketplaceName, plugins },
  };
}

export function createMarketplaceCatalogReader(options: {
  fs: FileSystem;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  fetch: typeof fetch;
  bundled?: () => Promise<unknown>;
}) {
  let origin: Promise<string> | undefined;
  let pending: Promise<unknown> | undefined;
  let expires = 0;
  let last: unknown;
  const refresh = async () => {
    const bundled = await (options.bundled ?? (() => readCuratedCatalog(options.fs, undefined, options.environment)))();
    const localCatalogPath = configuredCatalogPath(bundled);
    if (!record(bundled)) throw new Error('Invalid bundled catalog.');
    const base = Schema.decodeUnknownSync(pluginCatalogSchema)(bundled.pluginCatalog);
    origin ??= readHostMarketplaceOrigin(
      options.fs,
      options.homeDirectory,
      options.environment,
      BACKGROUND_CONTEXT,
      path,
    ).then(marketplaceOrigin);
    const authority = await origin;
    const cache = marketplaceSnapshotPath(options.homeDirectory, options.environment, authority, path);
    let remote: ReturnType<typeof parseMarketplaceDocument> | undefined;
    try {
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(5000)]);
      const response = await options.fetch(`${authority}/marketplace/v1/catalog.json`, {
        signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      });
      if (!response.ok || response.redirected) throw new Error('Marketplace is unavailable.');
      remote = parseMarketplaceDocument(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(response.body, 2 * 1024 * 1024)),
        ),
      );
      marketplaceSnapshotEntries(JSON.stringify({ origin: authority, document: remote }), authority, path);
    } catch {
      remote = undefined;
      options.signal.throwIfAborted();
      const text = await readTextIfExists(options.fs, cache, BACKGROUND_CONTEXT);
      if (text !== undefined && text.length <= 2 * 1024 * 1024) {
        try {
          const snapshot: unknown = JSON.parse(text);
          marketplaceSnapshotEntries(text, authority, path);
          if (record(snapshot) && snapshot.origin === authority) remote = parseMarketplaceDocument(snapshot.document);
        } catch {
          // Ignore an invalid optional snapshot and use only the bundled catalog.
          remote = undefined;
        }
      }
    }
    const ids = new Set(base.layers.map(({ id }) => id));
    const reserved = new Set([
      ...Object.keys(base.packageTiers),
      ...base.layers.flatMap(({ packages }) => packages.flatMap(({ name }) => (name ? [name] : []))),
    ]);
    const admitted =
      remote?.pluginCatalog.layers.filter(
        (layer) => !ids.has(layer.id) && layer.packages.every(({ name }) => !!name && !reserved.has(name)),
      ) ?? [];
    if (remote) {
      // Persist only the collision-filtered document, so offline domain discovery observes the same release.
      remote.pluginCatalog.layers = admitted;
      getOrThrow(await options.fs.createDir(path.dirname(cache), { recursive: true }, BACKGROUND_CONTEXT));
      await writeFileAtomic(
        options.fs,
        cache,
        JSON.stringify({ origin: authority, document: remote }),
        BACKGROUND_CONTEXT,
        path,
      );
    }
    const combined = {
      ...bundled,
      pluginCatalog: { packageTiers: base.packageTiers, layers: [...base.layers, ...admitted] },
    };
    baseCatalogs.set(combined, ids);
    registries.set(combined, new Map(admitted.map(({ id }) => [id, `${authority}/registry`])));
    if (localCatalogPath !== undefined) {
      localCatalogs.set(combined, { manifestPath: localCatalogPath, layers: ids });
    }
    return combined;
  };
  const revalidate = () =>
    (pending ??= refresh()
      .then((catalog) => {
        last = catalog;
        expires = Date.now() + 60_000;
        return catalog;
      })
      .finally(() => {
        pending = undefined;
      }));
  return async () => {
    if (last === undefined) return revalidate();
    if (Date.now() >= expires) {
      if (options.environment.PO_PACKAGE_CATALOG?.trim()) return revalidate();
      // For ordinary CLI catalogs, a failed refresh keeps the last one and retries next read.
      void revalidate().catch(() => undefined);
    }
    return last;
  };
}
