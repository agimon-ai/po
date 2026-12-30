import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';

/** The preset that needs no presets.yaml entry: every bundled package, as before presets applied on the edge. */
export const EDGE_DEFAULT_PRESET = 'default';

/** The presets.yaml facts the edge applies: which layers each preset turns on, and which packages each layer names. */
export interface EdgePresets {
  readonly layers: Readonly<Record<string, { readonly packages?: readonly (string | { readonly name: string })[] }>>;
  readonly preset: Readonly<Record<string, { readonly layers: readonly string[] }>>;
}

/**
 * Candidates owned per presets.yaml, so a child session's preset selects the bundled packages its layers name.
 * A package no layer names is fixed and runs under every preset; the default preset keeps every package.
 * ponytail: only bundled packages can be selected; a layer naming an unbundled package simply adds nothing.
 */
export function presetOwnedEntries<
  T extends { readonly packageName: string; readonly owners: readonly { preset: string; layer: string }[] },
>(entries: readonly T[], presets: EdgePresets): T[] {
  const presetNames = Object.keys(presets.preset).filter((name) => name !== EDGE_DEFAULT_PRESET);
  return entries.map((entry) => {
    const layers = Object.entries(presets.layers)
      .filter(([, layer]) =>
        layer.packages?.some((item) => (typeof item === 'string' ? item : item.name) === entry.packageName),
      )
      .map(([name]) => name);
    return {
      ...entry,
      owners: [
        ...entry.owners,
        ...presetNames.flatMap((preset) =>
          layers.length === 0 ? [{ preset, layer: 'default' }] : layers.map((layer) => ({ preset, layer })),
        ),
      ],
    };
  });
}

/**
 * The selection a cloud child session starts with. Modes are selection state, as the Node runtime seeds them; a
 * top-level field is never read, so a missing state left workflow modes off. A named preset turns on its layers
 * from presets.yaml; one presets.yaml does not define is refused rather than started without its packages.
 */
export function workflowSessionSelection(selection: PoHubSessionCreateRequest['selection'], presets?: EdgePresets) {
  const preset = selection?.preset ?? EDGE_DEFAULT_PRESET;
  const layers = preset === EDGE_DEFAULT_PRESET ? [] : presets?.preset[preset]?.layers;
  if (layers === undefined) throw new Error(`Preset '${preset}' is not defined in /workspace/.po/presets.yaml.`);
  return {
    preset,
    activeLayers: [...layers],
    domains: [...(selection?.domains ?? [])],
    ...(selection?.profile == null ? {} : { profile: selection.profile }),
    state: { mode: [...(selection?.modes ?? [])] },
  };
}
