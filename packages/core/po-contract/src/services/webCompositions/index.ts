export type WebCompositionScope = 'host' | 'workspace' | 'session';

export type WebCompositionMount =
  | { scope: 'host' }
  | { scope: 'workspace'; workspaceId: string }
  | { scope: 'session'; sessionId: string };

export interface WebCompositionBrainMetadata {
  version: 1;
  slots: {
    name: string;
    scope: WebCompositionScope;
    description?: string;
    parent?: string;
    kind: 'data' | 'component';
  }[];
  fills: {
    id: string;
    slot: string | null;
    scope: WebCompositionScope;
    placement: 'verified' | 'unverified';
  }[];
  diagnostics: string[];
}

export interface WebCompositionLocaleCatalog {
  [key: string]: string;
}

/** Immutable browser contribution generation paired with a server mount. */
export interface PublishedWebComposition {
  id: string;
  scope: WebCompositionScope;
  revision: number;
  manifestUrl: string;
  rawAssetBaseUrl: string;
  verifiedAssetBaseUrl: string;
  /** Host-composition messages, absent on legacy hosts. Language labels still come from plugins. */
  localeCatalogs?: Readonly<Record<string, WebCompositionLocaleCatalog>>;
  /** `[slot, entry]` for each of this mount's plugin copies, the entry an absolute path below the asset prefixes. */
  pluginEntries: [string, string][];
  /** Every signed file this mount's slots can load, absolute below the asset prefixes. */
  assetPaths: string[];
  /** Per-plugin stylesheets of this mount's plugins only, so other mounts' classes never apply here. */
  stylePaths: string[];
  channels: string[];
  /** The slots resolved for this mount; the shared build may hold more. */
  plugins: string[];
  /**
   * Per-slot content fingerprints over each slot's entry and every file it ships, keyed by slot.
   * A client keeps a slot mounted while its fingerprint is unchanged. Absent on legacy hosts,
   * where a client falls back to remounting the whole composition.
   */
  pluginFingerprints?: Readonly<Record<string, string>>;
}

/** Immutable native contribution generation paired with a server mount. */
export interface PublishedMobileComposition {
  id: string;
  scope: WebCompositionScope;
  revision: number;
  manifestUrl: string;
  rawAssetBaseUrl: string;
  localeCatalogs?: PublishedWebComposition['localeCatalogs'];
  /** `[pluginId, modulePath]` for each plugin of this mount that built; the shell loads each on its own. */
  pluginEntries: [string, string][];
  /** Shared host UI entry in the same signed generation; absent on legacy hosts. */
  uiEntry?: string;
  channels: string[];
  /** The `poNative.pluginId` values resolved for this mount; the shell installs only these. */
  plugins: string[];
  /** Per-plugin module fingerprints keyed by pluginId; absent on legacy hosts. See PublishedWebComposition. */
  pluginFingerprints?: Readonly<Record<string, string>>;
}

/** One plugin copy in a global web build: its slot entry and the files that entry can load. */
export interface GlobalWebBuildPlugin {
  pluginId: string;
  /** The copy's identity: the pluginId for a host plugin, else the pluginId plus a package hash. */
  slot: string;
  packageDir: string;
  isHost: boolean;
  /** Descriptions from the same package manifest used to build this plugin copy. */
  brain?: { packageName: string; metadata: WebCompositionBrainMetadata };
  /** The slot entry module below `pluginsDirectory`. */
  entry: string;
  /** Every file below `pluginsDirectory` the entry reaches through static and dynamic imports, plus its stylesheet. */
  files: readonly string[];
  /** The stylesheets of the entry's static import closure. */
  css: readonly string[];
}

/** One global web build: the shell, the shared plugin composition, and one stylesheet per plugin copy. */
export interface GlobalWebBuild {
  /** Content key of the build; equal keys hold identical bytes. */
  key: string;
  /** Signed cockpit shell directory. */
  webDirectory: string;
  /** Shared plugin composition directory, published once for every mount. */
  pluginsDirectory: string;
  /** Every plugin copy in the build, in build order. */
  plugins: readonly GlobalWebBuildPlugin[];
  /** Content-hashed stylesheet paths below `pluginsDirectory`, keyed by slot. */
  pluginStyles: Readonly<Record<string, string>>;
  /** Stylesheet a mount without plugin styles still loads, for the host shell and fallback template. */
  baseStyle?: string;
}

/** One global native build: one signed CommonJS module per plugin, shared by every mount. */
export interface GlobalMobileBuild {
  /** Content key of the build; equal keys hold identical bytes. */
  key: string;
  /** Directory holding the plugin modules, each at the top level. */
  pluginsDirectory: string;
  /** Each built plugin's module path below `pluginsDirectory`; a plugin that failed to build is absent. */
  pluginEntries: Readonly<Record<string, string>>;
  /** The shared host-owned UI module, signed alongside the plugins. Absent on legacy builds. */
  uiEntry?: string;
}

/** Signed by the host bundle signer: `origin`, `hostPublicKey`, `deviceNonce`. */
export const HOST_CHANNEL_KEY_TAG = 'po/host-channel-key/v1';

const absolute = (file: string): string => (file.startsWith('/') ? file : `/${file}`);

/** The build's plugin copies for exactly the given slots, in slot order. */
function slotPlugins(build: GlobalWebBuild, slots: readonly string[]): GlobalWebBuildPlugin[] {
  return slots.flatMap((slot) => build.plugins.filter((plugin) => plugin.slot === slot));
}

/**
 * The stylesheets of exactly the given slots, each loaded once: the stylesheets their code
 * imports first, then each slot's own stylesheet in slot order.
 */
export function mountStylePaths(build: GlobalWebBuild, slots: readonly string[]): string[] {
  const paths = slots.map((slot) => build.pluginStyles[slot]).filter((style) => style !== undefined);
  if (paths.length === 0 && build.baseStyle !== undefined) paths.push(build.baseStyle);
  const imported = slotPlugins(build, slots).flatMap((plugin) => plugin.css);
  return [...new Set([...imported, ...paths].map(absolute))];
}

/** Every file the given slots can load: their reachable files and static stylesheets, each once. */
export function mountAssetPaths(build: GlobalWebBuild, slots: readonly string[]): string[] {
  return [
    ...new Set(
      slotPlugins(build, slots)
        .flatMap((plugin) => [...plugin.files, ...plugin.css])
        .map(absolute),
    ),
  ];
}

/** How one mount's slots changed between two compositions, by slot fingerprint. */
export interface PluginFingerprintDiff {
  unchanged: string[];
  changed: string[];
  added: string[];
  removed: string[];
}

/**
 * Diffs two per-slot fingerprint maps in `nextSlots` order. Returns undefined when either side
 * has no fingerprints (a legacy host), so the caller falls back to a whole-composition remount.
 * A slot listed in `nextSlots` without a fingerprint always counts as changed.
 */
export function diffPluginFingerprints(
  previous: Readonly<Record<string, string>> | undefined,
  previousSlots: readonly string[],
  next: Readonly<Record<string, string>> | undefined,
  nextSlots: readonly string[],
): PluginFingerprintDiff | undefined {
  if (previous === undefined || next === undefined) return undefined;
  const diff: PluginFingerprintDiff = { unchanged: [], changed: [], added: [], removed: [] };
  const before = new Set(previousSlots);
  const after = new Set(nextSlots);
  for (const slot of after) {
    if (!before.has(slot)) diff.added.push(slot);
    else if (Object.hasOwn(next, slot) && Object.hasOwn(previous, slot) && previous[slot] === next[slot])
      diff.unchanged.push(slot);
    else diff.changed.push(slot);
  }
  for (const slot of before) if (!after.has(slot)) diff.removed.push(slot);
  return diff;
}
