import { normalizeFederationOperations, type FederationCapabilities } from '@agimon-ai/po-core';
import { canonicalContractJson, parseApiContract } from '@agimon-ai/po-core/apiContracts';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { validCapabilityOperations } from '@agimon-ai/po-mesh';
import { Hex } from 'effect/encoding';

import { version as poCliVersion } from '../../../package.json';
import { cliHost, pathToFileURL, path } from '../../bin/hostBootstrap';
import type { ExtensionComposition } from '../cli/extensionAssembler';
import { webPluginPackageFingerprint, webPluginPackageFingerprintV2 } from '../web/webPluginGenerate';
import { scanWebPlugins } from '../web/webPluginScan';
import { serverPackageCandidates } from './index';

const textEncoder = new TextEncoder();
const sha256Hex = (value: string | Uint8Array): string => {
  const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? textEncoder.encode(value) : value);
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
};
const digest = (text: string) => sha256Hex(text);

/** Reads installed metadata in-process. No server plugin is imported to discover its operations. */
export async function collectNodeCapabilities(
  roots: readonly { root: string; compositions: readonly ExtensionComposition[] }[],
  files: FileSystem,
  notice: (message: string) => void,
  templateIds: readonly string[] = [],
  webPluginRoots: readonly string[] = [],
  advertiseExecution = false,
  advertiseDirectory = false,
): Promise<Pick<FederationCapabilities, 'packages' | 'templates' | 'webPlugins'>> {
  // ponytail: this host inventory includes selected packages even when no session mounts them.
  // Phase 7 C8 execution must return a typed unavailable error for an unmounted package.
  const packages: FederationCapabilities['packages'] = [];
  const pluginRoots = new Set(webPluginRoots);
  const inventory = new Map<
    string,
    { pkg: FederationCapabilities['packages'][number]; roots: Set<string>; identity: string; conflict: boolean }
  >();
  for (const selection of roots) {
    for (const { declaration } of await serverPackageCandidates(selection.compositions, notice, files)) {
      const root = declaration.packageDir;
      pluginRoots.add(root);
      const manifest = JSON.parse(
        getOrThrow(await files.readTextFile(path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
      );
      const name = declaration.packageName;
      const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
      const operations: FederationCapabilities['packages'][number]['operations'] = [];
      const declared: unknown = manifest.poServer?.federation?.operations;
      if (declared !== undefined) {
        const rows =
          declared && typeof declared === 'object' && !Array.isArray(declared)
            ? Object.entries(declared).map(([scope, names]) => ({ scope, names }))
            : undefined;
        // A package synced before the rename keys its allowlist 'global'; hosts advertise 'host'.
        if (validCapabilityOperations(rows)) {
          for (const { scope, names } of normalizeFederationOperations(rows)) {
            // Execution uses the dedicated C5 boundary, never a generic package route.
            const visible = names.filter((operation) =>
              operation === 'directory.discover'
                ? advertiseDirectory &&
                  name === '@agimon-ai/po-network' &&
                  manifest.name === name &&
                  scope === 'workspace'
                : !operation.startsWith('execution.') ||
                  (advertiseExecution &&
                    name === '@agimon-ai/po-network' &&
                    manifest.name === name &&
                    scope === 'workspace' &&
                    /^execution[.](probe|admit|read|observe|control)$/.test(operation)),
            );
            if (visible.length || !names.length) operations.push({ scope, names: visible });
          }
        } else notice(`Invalid federation operation allowlist for '${name}'; operations omitted.`);
      }
      let contractFingerprint = digest(`${name}@${version}`);
      try {
        const entry: unknown = manifest.poServer?.contracts?.dist;
        if (typeof entry !== 'string' || !entry.startsWith('./') || entry.includes('..') || /[\\%?#]/u.test(entry))
          throw new Error('No contained contract entry');
        const built = getOrThrow(await files.canonicalPath(path.join(root, entry), BACKGROUND_CONTEXT));
        const relative = path.relative(getOrThrow(await files.canonicalPath(root, BACKGROUND_CONTEXT)), built);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Contract escapes package');
        const bytes = getOrThrow(await files.readTextFile(built, BACKGROUND_CONTEXT));
        const contract = await import(`${pathToFileURL(built).href}?sha256=${digest(bytes)}`);
        contractFingerprint = digest(canonicalContractJson(parseApiContract(contract.default)));
      } catch {
        // An unreadable contract uses the specified name/version fingerprint, not an executable fallback.
        contractFingerprint = digest(`${name}@${version}`);
      }
      const pkg = { name, version, contractFingerprint, operations };
      const identity = JSON.stringify([
        version,
        ['host', 'workspace', 'session'].map((scope) => [
          scope,
          [...(operations.find((row) => row.scope === scope)?.names ?? [])].sort(),
        ]),
      ]);
      const previous = inventory.get(name);
      if (previous) {
        previous.roots.add(selection.root);
        previous.conflict ||= previous.identity !== identity;
      } else inventory.set(name, { pkg, identity, roots: new Set([selection.root]), conflict: false });
    }
  }
  // ponytail: conflicting per-workspace package versions/operations are not advertised.
  // Phase 7 can add per-workspace package entries to C7 instead of dropping these packages.
  for (const [name, entry] of inventory) {
    if (entry.conflict)
      notice(
        `Conflicting federation package '${name}' in roots: ${[...entry.roots].sort().join(', ')}; package omitted.`,
      );
    else packages.push(entry.pkg);
  }
  // ponytail: only configured templates are advertised, not every installed template.
  // Phase 7 remote UI can replace this ceiling with a package.json template declaration.
  const templates = [...new Set(templateIds)]
    .sort()
    .map((id) => ({ id, fingerprint: digest(`${id}@${poCliVersion}`) }));
  // Shells compare the v1 fingerprint, so v1 is advertised; v2 also covers every shipped chunk,
  // so two roots whose entries match but whose chunks differ still count as a conflict.
  const pluginInventory = new Map<
    string,
    { pluginId: string; fingerprint: string; shipped: string; roots: Set<string>; conflict: boolean }
  >();
  for (const plugin of await scanWebPlugins(undefined, [...pluginRoots], notice)) {
    const fingerprint = await webPluginPackageFingerprint(plugin);
    const shipped = await webPluginPackageFingerprintV2(plugin);
    const previous = pluginInventory.get(plugin.packageName);
    if (previous) {
      previous.roots.add(plugin.packageDir);
      previous.conflict ||=
        previous.fingerprint !== fingerprint || previous.shipped !== shipped || previous.pluginId !== plugin.pluginId;
    } else
      pluginInventory.set(plugin.packageName, {
        pluginId: plugin.pluginId,
        fingerprint,
        shipped,
        roots: new Set([plugin.packageDir]),
        conflict: false,
      });
  }
  for (const [packageName, entry] of pluginInventory)
    if (entry.conflict)
      notice(
        `Conflicting web plugin '${packageName}' fingerprints in roots: ${[...entry.roots].sort().join(', ')}; plugin omitted.`,
      );
  const webPlugins = [...pluginInventory]
    .filter(([, entry]) => !entry.conflict)
    .map(([packageName, { pluginId, fingerprint }]) => ({ packageName, pluginId, fingerprint }))
    .sort((a, b) => a.packageName.localeCompare(b.packageName));
  return { packages: packages.sort((a, b) => a.name.localeCompare(b.name)), templates, webPlugins };
}
