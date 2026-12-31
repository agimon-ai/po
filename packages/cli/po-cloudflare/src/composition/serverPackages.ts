// The server packages the session object installs.

import { PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_WORKSPACE_CONFIG_STORE_CONTRACT } from '@agimon-ai/po-config/configStore';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { aggregateLocale } from '@agimon-ai/po-core/locale';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import { defineEffectServerPlugin, isPoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import {
  type LiveServerPackageEntry,
  loadServerPackages,
  type LoadedServerPackage,
  type PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import SERVER_PACKAGES, { contentRevisions, localePacks } from 'virtual:po-server-packages';

import { cloudSessionPlugin, type CloudTeam } from './cloudTeam';
import { CLOUD_PARITY_LEDGER } from './parityPolicy';

/** Only the owner serves authenticated writes. Session hosts observe the resulting config. */
export function bindPlanSettings(scope: PoServerScope, listeners: Set<() => void | Promise<void>>) {
  return scope.bind(
    { name: 'po/plan-owner-settings', scope: 'host' },
    {
      onChange(listener: () => Promise<void>) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  );
}

const SESSION: readonly PoApiScope[] = ['session'];
// The session object's host hierarchy is separate from the owner's authenticated settings routes.
const GLOBAL_PACKAGES = new Map<string, readonly PoApiScope[]>(
  CLOUD_PARITY_LEDGER.filter((entry) => entry.scopes.includes('host')).map((entry) => [
    entry.packageName,
    entry.scopes,
  ]),
);
const ownerPackages: ReadonlySet<string> = new Set(
  CLOUD_PARITY_LEDGER.filter((entry) => entry.ownerHost).map((entry) => entry.packageName),
);

// Only the host's static importer can attest a protected source: every protected package this Worker
// composes statically is imported from its own bundle, never from a package-controlled URL.
const PROTECTED_MODULES = [
  // Only attest migration owners in the compiled import table, never caller-supplied entries.
  ...Object.keys(SERVER_PACKAGES).filter((name) => SERVER_PACKAGES[name]!.migrations),
  '@agimon-ai/po-db',
  '@agimon-ai/po-mcp',
  '@agimon-ai/po-vault',
  '@agimon-ai/po-environment',
  '@agimon-ai/po-profile',
];
function staticSources(modules: readonly string[]) {
  const sources = new Map<string, { module: string; url: string }>();
  for (const module of modules) {
    if (Object.hasOwn(SERVER_PACKAGES, module)) sources.set(module, { module, url: module });
  }
  return sources;
}
const trustedStorageSources = staticSources(PROTECTED_MODULES);
const trustedParticipantSources = staticSources([
  // Source evidence only. Core grants media separately from transaction participation.
  '@agimon-ai/po-voice',
  '@agimon-ai/po-help',
  '@agimon-ai/po-space',
  '@agimon-ai/po-codemode',
  '@agimon-ai/po-mode',
  // Lets a workflow step name a preset; it grants no transaction cells.
  '@agimon-ai/po-workflow',
]);

/**
 * The composed packages as bundle entries. The session host also takes them as its selection
 * candidates, which is how it knows each package's owners.
 */
export const EDGE_PACKAGE_ENTRIES: readonly LiveServerPackageEntry[] = Object.keys(SERVER_PACKAGES).map(
  (packageName) => ({
    packageName,
    // Audit tables belong to the shared authority, not the session object's po/db.
    ...(packageName !== '@agimon-ai/po-audit-trail' &&
      SERVER_PACKAGES[packageName]!.migrations && {
        migrations: SERVER_PACKAGES[packageName]!.migrations,
        loadMigrations: SERVER_PACKAGES[packageName]!.loadMigrations,
        loadModels: SERVER_PACKAGES[packageName]!.loadModels,
      }),
    contentRevision: contentRevisions[packageName] ?? null,
    entry: './generated/server.ts',
    module: packageName,
    url: packageName,
    scopes: GLOBAL_PACKAGES.get(packageName) ?? SESSION,
    owners: [{ preset: 'default', layer: 'default' }],
    required: true,
  }),
);

/**
 * The same admitted entries drive loading and session selection, including child sessions. Voice and
 * browse are selected only when the host binds what they need, so their skills are not advertised otherwise.
 */
export function edgePackageEntries(
  voiceEnabled = false,
  browseEnabled = false,
  guidanceEnabled = false,
  feedbackEnabled = false,
  imagesEnabled = false,
  designEnabled = false,
): readonly LiveServerPackageEntry[] {
  return EDGE_PACKAGE_ENTRIES.filter(
    (entry) =>
      (voiceEnabled || entry.packageName !== '@agimon-ai/po-voice') &&
      (browseEnabled || entry.packageName !== '@agimon-ai/po-browse') &&
      (guidanceEnabled || entry.packageName !== '@agimon-ai/po-model-guidance') &&
      (feedbackEnabled || entry.packageName !== '@agimon-ai/po-user-feedback') &&
      (imagesEnabled || entry.packageName !== '@agimon-ai/po-image-gen') &&
      (designEnabled || entry.packageName !== '@agimon-ai/po-style-system'),
  );
}

// Only completed build-owned catalogs cross requests. Never retain caller entries or pending I/O.
const localeCache = new Map<string, Awaited<ReturnType<typeof projectLocales>>>();
const LOCALE_CACHE_LIMIT = 32;

export async function edgeLocales(entries: readonly LiveServerPackageEntry[], assets?: Fetcher) {
  const selected = new Set(
    entries
      .map(({ packageName }) => packageName)
      .filter((name) => Object.hasOwn(SERVER_PACKAGES, name) || Object.hasOwn(localePacks, name)),
  );
  const key = JSON.stringify(['__PO_MEASURED_RUNTIME_REVISION__', [...selected].sort()]);
  const catalogs = localeCache.get(key) ?? (await projectLocales(selected, assets));
  localeCache.delete(key);
  localeCache.set(key, catalogs);
  if (localeCache.size > LOCALE_CACHE_LIMIT) localeCache.delete(localeCache.keys().next().value!);
  return structuredClone(catalogs);
}

async function projectLocales(selected: ReadonlySet<string>, assets?: Fetcher) {
  const tags = new Set([...selected].flatMap((name) => (localePacks[name] === undefined ? [] : [localePacks[name]])));
  if (!tags.size) return {};
  // Keep the translation tables out of the startup graph for requests that never need them.
  const tables = await import('virtual:po-package-locales');
  const paths = 'localePaths' in tables ? tables.localePaths : undefined;
  return Object.fromEntries(
    await Promise.all(
      [...tags].map(async (tag) => {
        let catalogs: Record<string, unknown>;
        if (paths) {
          const path = paths[tag];
          if (!assets || !path) throw new Error('Missing translation asset binding or path for ' + tag);
          const response = await assets.fetch('https://assets.internal' + path);
          if (!response.ok) throw new Error('Translation asset unavailable for ' + tag);
          catalogs = await response.json<Record<string, unknown>>();
        } else {
          catalogs = Object.fromEntries(
            Object.entries(tables.packageLocales).map(([name, byTag]) => [name, byTag?.[tag]]),
          );
        }
        const roots = Object.keys(catalogs).filter(
          (name) => !Object.hasOwn(SERVER_PACKAGES, name) || selected.has(name),
        );
        return [tag, await aggregateLocale(roots, tag, async (name) => JSON.stringify(catalogs[name]))] as const;
      }),
    ),
  );
}
// The edge package reader holds this same map. Only publish complete, verified build data,
// never an in-flight request or tenant data, across activations in the same isolate.
let resourcesReady = false;
export async function loadPackageResources(assets?: Fetcher) {
  if (resourcesReady) return;
  const tables = await import('virtual:po-bundle');
  if (!('resourceDigest' in tables)) return;
  const { default: files, resourceDigest } = tables;
  if (!assets) throw new Error('Missing package asset binding');
  const response = await assets.fetch(`https://assets.internal/po-resources/${resourceDigest}.json`);
  if (!response.ok) throw new Error('Package resources unavailable');
  const body = await response.text();
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  if (Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') !== resourceDigest)
    throw new Error('Package resources do not match this Worker');
  Object.assign(files, JSON.parse(body));
  resourcesReady = true;
}

/**
 * Loads the packages declared for this host level. Each is `required`, so a package that fails
 * to load fails the boot instead of becoming a notice: on the edge a missing package is a build bug.
 */
export async function loadEdgePackages(
  scope: 'owner' | 'host' | 'workspace' | 'session',
  onNotice: (message: string) => void,
  entries: readonly LiveServerPackageEntry[] = edgePackageEntries(),
  team?: CloudTeam,
  /** A subagent session's tools whose bodies run in its parent. */
  parentTools: readonly PoHeadlessTool[] = [],
): Promise<LoadedServerPackage[]> {
  const scopedEntries =
    scope === 'owner'
      ? // Session selection hides browse and voice where they are off; the owner's settings pages still need browse.
        EDGE_PACKAGE_ENTRIES.filter((entry) => ownerPackages.has(entry.packageName)).map((entry) => ({
          ...entry,
          // The owner binds Calendar's isolated DO authority, which migrates its own host tables.
          // Only session objects need the package's po/db migrations for the worker inbox.
          ...(entry.packageName === '@agimon-ai/po-calendar' && {
            migrations: undefined,
            loadMigrations: undefined,
            loadModels: undefined,
          }),
          scopes: ['host'] as const,
        }))
      : entries;
  const { packages } = await loadServerPackages(scope === 'owner' ? 'host' : scope, {
    trustedStorageSources,
    trustedParticipantSources,
    entries: scopedEntries,
    preset: 'default',
    activeLayers: [],
    onNotice,
    importer: async (url) => {
      if (url === '@agimon-ai/po-network') {
        const module = await import('@agimon-ai/po-network/extensions/server');
        return { default: cloudSessionPlugin(module.default, team, parentTools) };
      }
      const module = await SERVER_PACKAGES[url]!();
      if (scope === 'session' && url === '@agimon-ai/po-config') {
        // PoSessionObject binds both saved settings services with the admitted filesystem.
        // Keep the session's workspace engine, but don't publish unhosted settings over them.
        const config = (module as { default?: unknown } | undefined)?.default;
        if (!isPoEffectServerPlugin(config) || config.name !== url || !config.session) {
          throw new Error('Cloud config session plugin is unavailable.');
        }
        const workspace = config.provides?.workspace?.filter(
          (tag) =>
            tag.po.id !== PO_WORKSPACE_CONFIG_CONTRACT.po.id && tag.po.id !== PO_WORKSPACE_CONFIG_STORE_CONTRACT.po.id,
        );
        return { default: { ...config, provides: { ...config.provides, workspace } } };
      }
      if (url !== '@agimon-ai/po-audit-trail') return module;
      // Session mounts also build unhosted ancestor roots. The shared authority already
      // prunes by alarm, so mounting the local store here would pin each object with an hourly timer.
      const plugin = (module as { default?: unknown } | undefined)?.default;
      if (!isPoEffectServerPlugin(plugin) || plugin.name !== url || !plugin.session) {
        throw new Error('Cloud audit session plugin is unavailable.');
      }
      return { default: defineEffectServerPlugin({ name: plugin.name, session: plugin.session }) };
    },
  });
  return [...packages];
}
