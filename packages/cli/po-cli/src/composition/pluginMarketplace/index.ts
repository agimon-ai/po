import { readPresetsConfig, withSettingsWrite, type PresetsConfig } from '@agimon-ai/po-config/presets';
import {
  PluginInstallRequestSchema,
  pluginCatalogSchema,
  type PluginInstallOperation,
  type PluginInstallRequest,
  type PluginMarketplaceCatalog,
} from '@agimon-ai/po-core/apiContracts';
import { poApiCallerFrom, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, getOrThrow, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import { poHomeDirectory, poRuntimeDirectory } from '@agimon-ai/po-core/runtimePiSettings';
import { declaredServerPackagesOf, loadServerPackages, parsePoWebBrainMetadata } from '@agimon-ai/po-core/serverPlugin';
import { npmPackageName } from '@agimon-ai/po-core/verifiedArchive';
import { Schema } from 'effect';
import { Check } from 'typebox/value';

import { cliHost, pathToFileURL } from '../../bin/hostBootstrap';
import { installCuratedPackages, stageRuntimeManifest, type CuratedPackagePin } from '../layerPackageInstaller';
import {
  createMarketplaceCatalogReader,
  isBaseCatalogLayer,
  marketplaceLocalCatalogForLayer,
  marketplaceRegistryForLayer,
} from '../marketplaceCatalog';
import type { createOrgPluginLibrary } from '../orgPluginLibrary';
import { withSyncLock } from '../syncService';

const { consumerPackageEntry } = cliHost.drivers.modules;
const { installRuntimePackages } = cliHost.drivers.packages;

export interface PluginMarketplaceOptions {
  fs: FileSystem;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  globalRoot: string;
  workspaces: () => readonly { id: string; root: string }[];
  commit: (input: PluginInstallRequest, definition: { packages: string[] }, headers: Headers) => Promise<Response>;
  /** Loads the committed packages into every served scope; rejects when one of `packages` failed to load. */
  reconcile: (packages: readonly string[]) => Promise<void>;
  signal: AbortSignal;
  /** Fetch seam for the host-owned remote catalog and pinned archives. */
  fetch?: typeof fetch;
  orgLibrary?: ReturnType<typeof createOrgPluginLibrary>;
}

/** Narrow transaction seams keep failures testable without running downloaded code. */
export interface PluginMarketplaceDependencies {
  catalog?: () => Promise<unknown>;
  lock?: <T>(signal: AbortSignal, action: () => Promise<T>) => Promise<T>;
  configs?: () => Promise<{ scope: string; config: PresetsConfig }[]>;
  stage?: () => Promise<() => Promise<void>>;
  install?: (packages: CuratedPackagePin[], signal: AbortSignal) => Promise<void>;
  verify?: (packages: CuratedPackagePin[], root: string) => Promise<void>;
  rollback?: () => Promise<void>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const PACKAGE_NAME = /^@agimon-ai\/po-[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/u;

function localArchivePin(value: object, catalogPath: string, name: string): CuratedPackagePin['localArchive'] {
  if (!('packages' in value)) return undefined;
  const packages = value.packages;
  if (typeof packages !== 'object' || packages === null || Array.isArray(packages)) return undefined;
  const entry = (packages as Record<string, unknown>)[name];
  if (typeof entry !== 'object' || entry === null || !('archive' in entry) || entry.archive === undefined)
    return undefined;
  return {
    catalogPath,
    snapshot: value,
    archive: typeof entry.archive === 'string' ? entry.archive : '',
    catalogVersion: 'version' in entry && typeof entry.version === 'string' ? entry.version : undefined,
  };
}

function resolveLayer(value: unknown, id: string): CuratedPackagePin[] {
  if (typeof value !== 'object' || value === null || !('pluginCatalog' in value))
    throw new Error('Missing curated release catalog.');
  const catalog = Schema.decodeUnknownSync(pluginCatalogSchema)(value.pluginCatalog);
  const matches = catalog.layers.filter((layer) => layer.id === id);
  if (matches.length !== 1) throw new Error(`Unknown or duplicate curated layer: ${id}`);
  const registry = marketplaceRegistryForLayer(value, id);
  const localCatalogPath = registry ? undefined : marketplaceLocalCatalogForLayer(value, id);
  const packages = matches[0]!.packages;
  if (!packages.length) throw new Error(`Curated layer ${id} has no packages.`);
  const pins: CuratedPackagePin[] = [];
  for (const member of packages) {
    if (
      !member.name ||
      !(registry ? member.name.length <= 214 && npmPackageName.test(member.name) : PACKAGE_NAME.test(member.name)) ||
      !member.version ||
      !EXACT_VERSION.test(member.version) ||
      !member.integrity ||
      !INTEGRITY.test(member.integrity)
    )
      throw new Error(`Curated layer ${id} has an invalid target or is missing a release pin/integrity.`);
    if (pins.some((pin) => pin.name === member.name)) throw new Error(`Duplicate curated package: ${member.name}`);
    const localArchive = localCatalogPath ? localArchivePin(value, localCatalogPath, member.name) : undefined;
    pins.push({
      name: member.name,
      version: member.version,
      integrity: member.integrity,
      ...(registry ? { registry } : {}),
      ...(localArchive ? { localArchive } : {}),
    });
  }
  return pins;
}

export function createPluginMarketplace(
  options: PluginMarketplaceOptions,
  dependencies: PluginMarketplaceDependencies = {},
): PoApiHandler {
  const environment = {
    ...options.environment,
    HOME: options.homeDirectory,
    PO_HOME: poHomeDirectory(options.homeDirectory, options.environment, cliHost.path),
  };
  const directory = poRuntimeDirectory(options.homeDirectory, environment, cliHost.path);
  const readCatalog =
    dependencies.catalog ?? createMarketplaceCatalogReader({ ...options, fetch: options.fetch ?? fetch });
  const operations = new Map<string, { status: PluginInstallOperation; controller: AbortController }>();
  const readManifest = async (file: string) =>
    JSON.parse(getOrThrow(await options.fs.readTextFile(file, BACKGROUND_CONTEXT))) as Record<string, unknown>;
  const installedVersion = async (name: string, scope: string): Promise<string | undefined> => {
    const root =
      scope === 'host' ? options.globalRoot : options.workspaces().find(({ id }) => scope === `workspace:${id}`)?.root;
    const file = root === undefined ? undefined : consumerPackageEntry(`${name}/package.json`, root, environment);
    const result = await options.fs.readTextFile(
      file ?? cliHost.path.join(directory, 'node_modules', name, 'package.json'),
      BACKGROUND_CONTEXT,
    );
    if (!result.ok) return undefined;
    const manifest = JSON.parse(result.value) as Record<string, unknown>;
    return typeof manifest.version === 'string' ? manifest.version : undefined;
  };
  const configs =
    dependencies.configs ??
    (async () =>
      Promise.all(
        [
          { scope: 'host', root: options.globalRoot },
          ...options.workspaces().map((workspace) => ({ scope: `workspace:${workspace.id}`, root: workspace.root })),
        ].map(async ({ scope, root }) => ({
          scope,
          config: await readPresetsConfig(options.fs, root, BACKGROUND_CONTEXT, {
            path: cliHost.path,
            homeDirectory: options.homeDirectory,
            environment,
          }),
        })),
      ));
  const verify =
    dependencies.verify ??
    (async (pins, root) => {
      for (const pin of pins) {
        const file = consumerPackageEntry(`${pin.name}/package.json`, root, environment);
        if (!file) throw new Error(`Installed package does not resolve: ${pin.name}`);
        const manifest = await readManifest(file);
        if (manifest.name !== pin.name || manifest.version !== pin.version)
          throw new Error(`Resolved version mismatch: ${pin.name}@${pin.version}`);
        const declared = declaredServerPackagesOf(cliHost.path.dirname(file), manifest);
        for (const contribution of declared) {
          const info = await options.fs.fileInfo(
            cliHost.path.resolve(contribution.packageDir, contribution.dist),
            BACKGROUND_CONTEXT,
          );
          if (!info.ok || info.value.kind !== 'file') throw new Error(`Missing server contribution: ${pin.name}`);
          const module = cliHost.path.resolve(contribution.packageDir, contribution.dist);
          // Parse/import the contribution under the existing bounded loader, without applying it or enabling membership.
          await loadServerPackages(contribution.scopes[0]!, {
            preset: 'marketplace',
            activeLayers: [],
            entries: [
              {
                packageName: pin.name,
                entry: contribution.entry,
                module,
                url: pathToFileURL(module).href,
                scopes: contribution.scopes,
                owners: [{ preset: 'marketplace', layer: 'default' }],
                required: true,
              },
            ],
          });
        }
        if (manifest.poWeb !== undefined) {
          const web = manifest.poWeb;
          if (typeof web !== 'object' || web === null || !('client' in web) || typeof web.client !== 'string')
            throw new Error(`Invalid web contributions: ${pin.name}`);
          if ('brain' in web && !parsePoWebBrainMetadata(web.brain))
            throw new Error(`Invalid web contribution metadata: ${pin.name}`);
          const info = await options.fs.fileInfo(
            cliHost.path.resolve(cliHost.path.dirname(file), web.client),
            BACKGROUND_CONTEXT,
          );
          if (!info.ok || info.value.kind !== 'file') throw new Error(`Missing web contribution: ${pin.name}`);
        }
      }
    });
  const rollback =
    dependencies.rollback ??
    (async () => {
      if (
        (await readTextIfExists(options.fs, cliHost.path.join(directory, 'package.json'), BACKGROUND_CONTEXT)) !==
        undefined
      )
        await installRuntimePackages({
          dir: directory,
          poHome: poHomeDirectory(options.homeDirectory, environment, cliHost.path),
          environment,
          preferOffline: true,
        });
    });
  const checkClashes = async (pins: CuratedPackagePin[], status: PluginInstallOperation) => {
    for (const { scope, config } of await configs()) {
      for (const [preset, mode] of Object.entries(config.preset)) {
        for (const layer of [config.default, ...mode.layers.map((name) => config.layers[name])]) {
          for (const entry of layer?.packages ?? []) {
            const specifier = typeof entry === 'string' ? entry : entry.name;
            for (const pin of pins) {
              if (specifier !== pin.name && !specifier.startsWith(`${pin.name}@`)) continue;
              const version =
                specifier === pin.name ? await installedVersion(pin.name, scope) : specifier.slice(pin.name.length + 1);
              if (version !== undefined && version !== pin.version) {
                status.clash = { preset, installedVersion: version, wantedVersion: pin.version };
                throw new Error(
                  `Version clash: preset ${preset} (${scope}) holds ${pin.name}@${version}, requested ${pin.version}.`,
                );
              }
            }
          }
        }
      }
    }
  };
  const run = async (
    input: PluginInstallRequest,
    pins: CuratedPackagePin[],
    root: string,
    headers: Headers,
    status: PluginInstallOperation,
    signal: AbortSignal,
  ) => {
    try {
      await (dependencies.lock ?? ((signal, action) => withSyncLock(options.globalRoot, signal, action)))(
        signal,
        async () => {
          signal.throwIfAborted();
          await checkClashes(pins, status);
          const restore = await (dependencies.stage ?? (() => stageRuntimeManifest(options.fs, directory)))();
          try {
            status.state = 'installing';
            await (
              dependencies.install ??
              ((packages, signal) =>
                installCuratedPackages({ ...options, repoRoot: root, packages, signal, fetch: options.fetch ?? fetch }))
            )(pins, signal);
            signal.throwIfAborted();
            status.state = 'verifying';
            await verify(pins, root);
            signal.throwIfAborted();
            status.state = 'committing';
            const response = await withSettingsWrite(async () => {
              signal.throwIfAborted();
              await checkClashes(pins, status);
              // Bare names, as every other layer lists them: Po's loader resolves a name, and the
              // runtime manifest already holds the pinned version.
              return options.commit(input, { packages: pins.map(({ name }) => name) }, headers);
            });
            if (!response.ok) {
              if (response.status === 409) status.conflict = true;
              // Non-JSON failures still get a useful sentence, never expose a transport body as UI copy.
              const detail: unknown = await response.json().catch(() => undefined);
              throw new Error(
                typeof detail === 'object' && detail !== null && 'error' in detail && typeof detail.error === 'string'
                  ? detail.error
                  : `Preset membership was not committed (${response.status}).`,
              );
            }
            status.membershipCommitted = true;
          } catch (error) {
            try {
              await restore();
              await rollback();
            } catch (rollbackError) {
              status.rollbackError = `Runtime rollback failed: ${messageOf(rollbackError)}`;
            }
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        },
      );
      // Outside the sync lock: loading touches no runtime files, and the web build it asks for needs that lock.
      status.state = 'reconciling';
      await options.reconcile(pins.map(({ name }) => name));
      status.state = 'succeeded';
    } catch (error) {
      status.state = signal.aborted && !status.membershipCommitted ? 'cancelled' : 'failed';
      status.error = messageOf(error);
    }
  };
  return {
    async fetch(request) {
      // These stamps are supplied only by the authenticated host transport, not public client headers.
      const caller = poApiCallerFrom(request.headers);
      if (!caller) return Response.json({ error: 'Authenticated host transport required.' }, { status: 401 });
      const pathname = new URL(request.url).pathname;
      if (pathname === '/org-library' || pathname.startsWith('/org-library/')) {
        // An org download cannot be delegated by a remote paired device or Cloud gateway.
        if (caller.locality !== 'local')
          return Response.json({ error: 'Local host access required.' }, { status: 403 });
        if (!options.orgLibrary)
          return Response.json({ error: 'Desktop plugin library is unavailable.' }, { status: 503 });
        try {
          if (
            (request.method === 'GET' && pathname === '/org-library') ||
            (request.method === 'POST' && pathname === '/org-library/sync')
          )
            return Response.json(await options.orgLibrary.sync());
          if (request.method === 'POST' && pathname === '/org-library/enable')
            return Response.json(await options.orgLibrary.enable(await request.json()));
          if (request.method === 'POST' && pathname === '/org-library/disable')
            return Response.json(await options.orgLibrary.disable(await request.json()));
          return Response.json({ error: 'Method not allowed.' }, { status: 405 });
        } catch (error) {
          const details = error as { status?: unknown; offline?: unknown; unavailable?: unknown };
          const offline = details.offline === true;
          const unavailable = details.unavailable === true;
          const httpStatus =
            typeof details.status === 'number' && [401, 403, 409, 422, 503].includes(details.status)
              ? details.status
              : offline || unavailable
                ? 503
                : 422;
          return Response.json(
            {
              error: messageOf(error),
              ...(offline ? { offline: true } : {}),
              ...(unavailable ? { unavailable: true } : {}),
            },
            { status: httpStatus },
          );
        }
      }
      if (request.method === 'GET' && pathname === '/catalog') {
        try {
          const raw = await readCatalog();
          if (typeof raw !== 'object' || raw === null || !('pluginCatalog' in raw))
            throw new Error('Missing curated release catalog.');
          const catalog = Schema.decodeUnknownSync(pluginCatalogSchema)(raw.pluginCatalog);
          const layers: PluginMarketplaceCatalog['layers'] = [];
          for (const layer of catalog.layers) {
            const { id, name, description, category, icon, logo, publisher, tier } = layer;
            const packages = layer.packages.flatMap((member) => (member.name ? [member.name] : []));
            let installable = true;
            try {
              resolveLayer(raw, id);
            } catch {
              installable = false;
            }
            // Installed means Po's loader resolves it for the runtime: from the runtime's own
            // node_modules, or from the checkout that `po --environment <name>` pins every package to.
            const installed =
              packages.length > 0 &&
              packages.length === layer.packages.length &&
              packages.every(
                (name) =>
                  (marketplaceRegistryForLayer(raw, layer.id) ? npmPackageName.test(name) : PACKAGE_NAME.test(name)) &&
                  consumerPackageEntry(`${name}/package.json`, directory, environment) !== undefined,
              );
            const versions = new Set(layer.packages.map((member) => member.version));
            const version = versions.size === 1 ? layer.packages[0]?.version : undefined;
            layers.push({
              id,
              name,
              description,
              category,
              icon,
              ...(logo === undefined ? {} : { logo }),
              developer: layer.developer,
              tools: layer.tools,
              skills: layer.skills,
              requirements: layer.requirements,
              publisher,
              tier,
              packages,
              // Do not let a missing member turn a larger group into a match for a smaller preview.
              ...(isBaseCatalogLayer(raw, id) && packages.length > 0 && packages.length === layer.packages.length
                ? { baseCatalog: true as const }
                : {}),
              installable,
              installed,
              ...(version === undefined ? {} : { version }),
            });
          }
          return Response.json({ layers, packageTiers: catalog.packageTiers } satisfies PluginMarketplaceCatalog);
        } catch (error) {
          return Response.json({ error: messageOf(error) }, { status: 422 });
        }
      }
      if (request.method === 'POST' && pathname === '/installs') {
        if (caller.locality === 'remote' && caller.stepUp !== 'verified')
          return Response.json({ error: 'Fresh step-up required.' }, { status: 403 });
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: 'Invalid JSON.' }, { status: 400 });
        }
        if (!Check(PluginInstallRequestSchema, body))
          return Response.json(
            { error: 'Expected a curated layer id, preset scope, name and hash only.' },
            { status: 400 },
          );
        const input = body as PluginInstallRequest;
        const root =
          input.scope === 'host'
            ? options.globalRoot
            : options.workspaces().find(({ id }) => input.scope === `workspace:${id}`)?.root;
        if (!root) return Response.json({ error: 'Workspace is not served on this host.' }, { status: 404 });
        let pins: CuratedPackagePin[];
        try {
          pins = resolveLayer(await readCatalog(), input.layer);
        } catch (error) {
          return Response.json({ error: messageOf(error) }, { status: 422 });
        }
        // Bound retained status and concurrent work. Keep the newest terminal results for polling.
        if (operations.size >= 100) {
          for (const [id, operation] of operations) {
            if (['succeeded', 'failed', 'cancelled'].includes(operation.status.state)) operations.delete(id);
            if (operations.size < 100) break;
          }
          if (operations.size >= 100)
            return Response.json({ error: 'Too many pending install operations.' }, { status: 429 });
        }
        const controller = new AbortController();
        const status: PluginInstallOperation = {
          id: crypto.randomUUID(),
          layer: input.layer,
          state: 'queued',
          membershipCommitted: false,
        };
        operations.set(status.id, { status, controller });
        // Do not tie a durable operation to the POST connection. Explicit cancellation or host shutdown owns it.
        void run(
          input,
          pins,
          root,
          new Headers(request.headers),
          status,
          AbortSignal.any([controller.signal, options.signal]),
        );
        return Response.json(status, { status: 202 });
      }
      const match = /^\/installs\/([^/]+)$/u.exec(pathname);
      const operation = match ? operations.get(match[1]!) : undefined;
      if (!operation) return Response.json({ error: 'Install operation not found.' }, { status: 404 });
      if (request.method === 'DELETE') {
        if (operation.status.membershipCommitted || operation.status.state === 'committing')
          return Response.json(
            { error: 'Membership commit has started; remove membership through presets.' },
            { status: 409 },
          );
        operation.controller.abort(new Error('Install cancelled.'));
      } else if (request.method !== 'GET') return Response.json({ error: 'Method not allowed.' }, { status: 405 });
      return Response.json(operation.status);
    },
    close() {
      for (const { controller } of operations.values()) controller.abort(new Error('Host stopped.'));
    },
  };
}
