import { readPresetsConfig, readPresetsConfigLenient, resolveLayers } from '@agimon-ai/po-config/presets';
import type { ConfigDiagnostic } from '@agimon-ai/po-config/types';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../bin/hostBootstrap';
import {
  createLayerResolvers,
  type ExtensionComposition,
  fixedPackagesOnly,
  resolveExtensionComposition,
} from './extensionAssembler';

/**
 * The composition that owns the declared layers no preset selects. It is never a selectable preset:
 * its packages only run in a session that was approved to add one of its layers.
 */
export const UNSELECTED_LAYERS_PRESET = 'po:unselected-layers';

// Share successful lookups only within one synchronous composition pass. Each occurrence
// still runs selection checks and gets its own layer indices, diagnostics and fingerprint.
function oncePerPass<Args extends string[], Result>(resolve: (...args: Args) => Result) {
  const results = new Map<string, Result>();
  return (...args: Args): Result => {
    const key = JSON.stringify(args);
    const known = results.get(key);
    if (known !== undefined) return known;
    const result = resolve(...args);
    if (result !== undefined) results.set(key, result);
    return result;
  };
}

/**
 * Every composition a root's config can select, one per preset, plus one for the declared layers no
 * preset selects, so those packages are prepared for a session that adds one.
 *
 * Resolved live, so a mode added to the config reaches the next read with no sync.
 */
export async function rootCompositions(input: {
  readonly root: string;
  readonly homeDirectory: string;
  readonly environment: Record<string, string | undefined>;
  /** Leaves a package that does not resolve yet out with a diagnostic; see `ExtensionContext`. */
  readonly tolerateUnsynced?: boolean;
  readonly discoverEmptyHome?: boolean;
  /** Leaves out every package and extension the config selects; see `fixedPackagesOnly`. */
  readonly safeMode?: boolean;
  /** Tolerates unknown keys in `presets.yaml` instead of throwing, forwarding diagnostics via `onDiagnostics`. */
  readonly lenient?: boolean;
  readonly onDiagnostics?: (diagnostics: readonly ConfigDiagnostic[]) => void;
  /** A lenient presets read this pass already made for this root, so the file is parsed once per pass. */
  readonly presets?: Awaited<ReturnType<typeof readPresetsConfigLenient>>;
}): Promise<ExtensionComposition[]> {
  const declared = await (async () => {
    const options = {
      homeDirectory: input.homeDirectory,
      environment: input.environment,
      path: cliHost.path,
    };
    if (input.lenient !== true) {
      return readPresetsConfig(cliHost.files(input.root), input.root, BACKGROUND_CONTEXT, options);
    }
    const loaded =
      input.presets ??
      (await readPresetsConfigLenient(cliHost.files(input.root), input.root, BACKGROUND_CONTEXT, options));
    if (loaded.diagnostics.length > 0) input.onDiagnostics?.(loaded.diagnostics);
    return loaded.config;
  })();
  const config = input.safeMode === true ? fixedPackagesOnly(declared) : declared;
  const source = createLayerResolvers(input.root, input.environment);
  const resolvers = {
    ...source,
    ownEntry: oncePerPass(source.ownEntry),
    packageEntry: oncePerPass(source.packageEntry),
    ...(source.packageEntries && { packageEntries: oncePerPass(source.packageEntries) }),
    ...(source.optionalPackageEntries && { optionalPackageEntries: oncePerPass(source.optionalPackageEntries) }),
    ...(source.localEntries && { localEntries: oncePerPass(source.localEntries) }),
    ...(source.localPackageEntries && { localPackageEntries: oncePerPass(source.localPackageEntries) }),
    ...(source.localPackageName && { localPackageName: oncePerPass(source.localPackageName) }),
  };
  const compose = (preset: string, layers: readonly string[]) =>
    resolveExtensionComposition({
      preset,
      layers: [...layers],
      presetsConfig: config,
      resolvers,
      ...(input.tolerateUnsynced === true ? { tolerateUnsynced: true } : {}),
    });
  const presets = Object.keys(config.preset).map((preset) => ({ preset, layers: resolveLayers(config, preset) }));
  // A fresh home still has the fixed server packages, without selecting optional layers.
  if (input.discoverEmptyHome && !presets.length && !Object.keys(config.layers).length) {
    return [compose(config.defaultPreset, [])];
  }
  const selected = new Set(presets.flatMap(({ layers }) => layers));
  const unselected = Object.keys(config.layers).filter((layer) => layer !== 'default' && !selected.has(layer));
  return [
    ...presets.map(({ preset, layers }) => compose(preset, layers)),
    ...(unselected.length === 0 ? [] : [compose(UNSELECTED_LAYERS_PRESET, unselected)]),
  ];
}
