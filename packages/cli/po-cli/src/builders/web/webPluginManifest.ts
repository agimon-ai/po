/**
 * The poWeb manifest vocabulary: how a package declares its web plugin in
 * package.json, validated and ordered; the filesystem is read only to name each
 * copy's slot by its real directory. The
 * scan adapter feeds this from real manifests; the sync bundler feeds it from
 * the installed composition's package roots.
 *
 * Plugins are independent: a manifest names no other plugin, and the order
 * plugins install in is only a tiebreak (registrationOrder, then pluginId),
 * because every relation between two plugins resolves by name once all of
 * them are installed. Package copies keep distinct slots so each mount can select its
 * own package; only repeated declarations of the same slot are dropped. Native
 * bundling still chooses one module per pluginId after retaining all admission roots.
 *
 * The native app's poNative blocks share this exact shape, so the same
 * validation reads either field.
 */

import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { parseNativeHostApiRange } from '@agimon-ai/po-core/native';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { parsePoWebBrainMetadata, type PoWebBrainMetadata } from '@agimon-ai/po-core/serverPlugin';

import { cliHost, path } from '../../bin/hostBootstrap';
import { WebPluginManifestError } from '../../dataTypes/webPluginManifestErrors';
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

/** The order a plugin installs at when its manifest names none. */
export const DEFAULT_REGISTRATION_ORDER = 1000;

export interface WebPluginEntryDeclaration {
  /** Package-relative ./path to the source entry. */
  entry: string;
}

export interface DeclaredWebPlugin {
  pluginId: string;
  /**
   * The registry name of this installed copy: the pluginId for a host plugin, otherwise
   * `${pluginId}.${first 8 hex of sha256(realpath(packageDir))}`, so two copies of one
   * pluginId installed from different directories never share a name.
   */
  slot: string;
  registrationOrder: number;
  packageDir: string;
  packageName: string;
  isHost: boolean;
  client: WebPluginEntryDeclaration;
  scopes: readonly ('host' | 'workspace' | 'session')[];
  /** Validated descriptive metadata frozen into this exact built plugin generation. */
  brain?: { packageName: string; metadata: PoWebBrainMetadata };
  /** Optional author-declared native host API SemVer interval (`poNative.hostApiRange`). */
  hostApiRange?: string;
}

/** The package.json field a plugin block lives in: the browser cockpit's or the native app's. */
export type PluginManifestField = 'poWeb' | 'poNative';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeEntry(
  packageDir: string,
  kind: string,
  value: unknown,
  field: PluginManifestField,
): WebPluginEntryDeclaration {
  const raw = typeof value === 'string' ? { entry: value } : value;
  if (!isRecord(raw))
    throw new WebPluginManifestError({ packageDir, detail: `${kind} must be a path or {entry}.`, field });
  const { entry } = raw;
  if (typeof entry !== 'string' || !entry.startsWith('./') || entry.includes('..')) {
    throw new WebPluginManifestError({
      packageDir,
      detail: `${kind}.entry must be a package-relative ./path with no '..'.`,
      field,
    });
  }
  return { entry };
}

const SLOT_HASH_LENGTH = 8;

/** The slot of one installed plugin copy; see DeclaredWebPlugin.slot. */
export async function pluginSlot(plugin: { pluginId: string; packageDir: string; isHost: boolean }): Promise<string> {
  if (plugin.isHost) return plugin.pluginId;
  let directory: string;
  try {
    directory = await getFs().realpath(plugin.packageDir);
  } catch {
    // A directory that no longer exists has no real path; its resolved path still names it stably.
    directory = path.resolve(plugin.packageDir);
  }
  const digest = sha256(directory);
  return `${plugin.pluginId}.${digest.slice(0, SLOT_HASH_LENGTH)}`;
}

/** The field's value normalized to a list: one plugin object or an array of them. */
export function pluginBlocksOf(manifest: Record<string, unknown>, field: PluginManifestField = 'poWeb'): unknown[] {
  const value = manifest[field];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** Validates one manifest's blocks into declared plugins; throws WebPluginManifestError on bad shape. */
export async function declaredPluginsOf(
  packageDir: string,
  manifest: Record<string, unknown>,
  isHost: boolean,
  field: PluginManifestField = 'poWeb',
): Promise<DeclaredWebPlugin[]> {
  const plugins: DeclaredWebPlugin[] = [];
  for (const block of pluginBlocksOf(manifest, field)) {
    if (!isRecord(block))
      throw new WebPluginManifestError({ packageDir, detail: 'each block must be an object.', field });
    const { pluginId, registrationOrder = DEFAULT_REGISTRATION_ORDER, client } = block;
    const scopes: unknown = block.scopes;
    if (Array.isArray(scopes) && scopes.includes('global')) {
      throw new WebPluginManifestError({
        packageDir,
        detail: "The 'global' scope was renamed to 'host'; resync the plugin.",
        field,
      });
    }
    if (
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      scopes.some((scope) => !['host', 'workspace', 'session'].includes(scope))
    ) {
      throw new WebPluginManifestError({
        packageDir,
        detail: 'scopes must explicitly name host, workspace, or session; resync the plugin.',
        field,
      });
    }
    if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
      throw new WebPluginManifestError({
        packageDir,
        detail: `pluginId '${String(pluginId)}' must be kebab-case.`,
        field,
      });
    }
    if (!Number.isInteger(registrationOrder) || (registrationOrder as number) < 0) {
      throw new WebPluginManifestError({
        packageDir,
        detail: `'${pluginId}' needs a non-negative integer registrationOrder.`,
        field,
      });
    }
    let hostApiRange: string | undefined;
    if (field === 'poNative' && block.hostApiRange !== undefined) {
      if (typeof block.hostApiRange !== 'string') {
        throw new WebPluginManifestError({ packageDir, detail: `'${pluginId}' hostApiRange must be a string.`, field });
      }
      try {
        parseNativeHostApiRange(block.hostApiRange);
      } catch (error) {
        throw new WebPluginManifestError({
          packageDir,
          detail: `'${pluginId}' ${error instanceof Error ? error.message : String(error)}`,
          field,
        });
      }
      hostApiRange = block.hostApiRange;
    }
    const metadata = field === 'poWeb' ? parsePoWebBrainMetadata(block.brain) : undefined;
    plugins.push({
      pluginId,
      slot: await pluginSlot({ pluginId, packageDir, isHost }),
      registrationOrder: registrationOrder as number,
      packageDir,
      packageName: typeof manifest.name === 'string' ? manifest.name : packageDir,
      isHost,
      client: normalizeEntry(packageDir, 'client', client, field),
      scopes,
      ...(hostApiRange === undefined ? {} : { hostApiRange }),
      ...(metadata && typeof manifest.name === 'string' && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(manifest.name)
        ? { brain: { packageName: manifest.name, metadata } }
        : {}),
    });
  }
  return plugins;
}

/** Code-unit order, never the locale's: the same packages must order the same on every machine. */
export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const byInstallOrder = (left: DeclaredWebPlugin, right: DeclaredWebPlugin): number =>
  left.registrationOrder - right.registrationOrder ||
  compareCodeUnits(left.pluginId, right.pluginId) ||
  compareCodeUnits(left.packageDir, right.packageDir);

/**
 * Deterministic install order with duplicate slots removed. Different package
 * copies survive the scan so mount selection can recognize every selected root.
 */
export function orderDeclaredPlugins(
  plugins: readonly DeclaredWebPlugin[],
  onNotice: (message: string) => void = () => undefined,
  field: PluginManifestField = 'poWeb',
): DeclaredWebPlugin[] {
  const sorted = [...plugins].sort(byInstallOrder);
  const byKey = new Map<string, DeclaredWebPlugin>();
  const kept: DeclaredWebPlugin[] = [];
  for (const plugin of sorted) {
    const key = plugin.slot;
    const holder = byKey.get(key);
    if (holder !== undefined) {
      onNotice(
        `${field === 'poNative' ? 'native' : 'web'} plugin '${plugin.pluginId}' from ${plugin.packageDir} is skipped: ${holder.packageDir} already declares it.`,
      );
      continue;
    }
    byKey.set(key, plugin);
    kept.push(plugin);
  }
  return kept;
}
