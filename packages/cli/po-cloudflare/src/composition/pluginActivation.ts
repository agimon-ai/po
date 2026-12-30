import { readPresetsView, withSettingsWrite, writePreset } from '@agimon-ai/po-config/presets';
import { PluginInstallRequestSchema, type PluginInstallOperation } from '@agimon-ai/po-core/apiContracts';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import { Check } from 'typebox/value';
import catalog from 'virtual:po-plugin-catalog';

import { CLOUD_PARITY_LEDGER } from './parityPolicy';
import { admissionSnapshot, UNSEEDED_GENERATION } from './pluginAdmission';

const PREFIX = '/api/plugins/marketplace';
type PresetsView = Awaited<ReturnType<typeof readPresetsView>>;
// New orgs start with these. Spreadsheet runs in its own engine Worker, so it costs a session nothing until used.
export const INITIAL_LAYERS: ReadonlySet<string> = new Set(
  CLOUD_PARITY_LEDGER.flatMap(({ layer, rollout }) => (rollout === 'initial' && layer ? [layer] : [])),
);

/** Preserve the packages older Workers loaded unconditionally. Interrupted seeding is safe to resume. */
export async function seedPluginPresets(fs: FileSystem, home: string, path: Path.Path): Promise<void> {
  await withSettingsWrite(async () => {
    let view = await readPresetsView(fs, home, {}, undefined, path);
    if (!view.presets.some(({ name }) => name === view.defaultPreset)) {
      const created = await writePreset(
        fs,
        home,
        {},
        'create',
        {
          scope: 'host',
          name: view.defaultPreset,
          description: 'Po Cloud plugins.',
          layers: [],
          expectedHash: view.hash,
        },
        undefined,
        [],
        path,
      );
      if ('error' in created) throw new Error(created.error);
      view = created;
    }
    await addLayers(fs, home, path, view, INITIAL_LAYERS);
  });
}

/** Adds the named compiled layers the default preset lacks, and counts them. Callers hold the settings write lock. */
async function addLayers(
  fs: FileSystem,
  home: string,
  path: Path.Path,
  start: PresetsView,
  ids: ReadonlySet<string>,
): Promise<number> {
  let added = 0;
  let view = start;
  const present = new Set(view.presets.find(({ name }) => name === view.defaultPreset)?.layers.map(({ name }) => name));
  for (const layer of catalog.layers.filter(({ id }) => ids.has(id) && !present.has(id))) {
    const next = await writePreset(
      fs,
      home,
      {},
      'add-layer',
      {
        scope: 'host',
        name: '',
        layer: layer.id,
        definition: { packages: layer.packages },
        expectedHash: view.hash,
      },
      undefined,
      [],
      path,
    );
    if ('error' in next) throw new Error(next.error);
    view = next;
    added += 1;
  }
  return added;
}

/** Only compiled curated packages are optional; foundation services never enter this list. */
export const optionalPluginPackages = [...new Set(catalog.layers.flatMap(({ packages }) => packages))];

export function activePluginPackages(view: PresetsView, preset = view.defaultPreset) {
  return new Set([
    ...view.alwaysIncluded,
    ...(view.presets.find(({ name }) => name === preset)?.layers.flatMap(({ packages }) => packages) ?? []),
  ]);
}

export async function pluginAdmissionSnapshot(
  fs: FileSystem,
  home: string,
  path: Path.Path,
  bundled: boolean,
  legacyCompatibility: boolean,
  preset?: string,
) {
  const view = await readPresetsView(fs, home, {}, undefined, path);
  return admissionSnapshot(
    optionalPluginPackages,
    activePluginPackages(view, preset),
    view.hash === '' ? UNSEEDED_GENERATION : view.hash,
    bundled,
    legacyCompatibility,
  );
}

/** Binding-only: the admitting gateway authenticates, checks roles and strips caller-supplied stamps. */
export async function pluginActivation(
  request: Request,
  fs: FileSystem,
  home: string,
  path: Path.Path,
  options: { nativeFeedbackVisible?: () => Promise<boolean> } = {},
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname === `${PREFIX}/catalog` && request.method === 'GET')
    return Response.json({ ...catalog, nativeFeedbackAllowed: (await options.nativeFeedbackVisible?.()) === true });
  // ponytail: compiled activation finishes in this request. Durable operations belong to runtime bundling.
  if (pathname !== `${PREFIX}/installs`)
    return Response.json({ error: 'Install operation not found.' }, { status: 404 });
  if (request.method !== 'POST') return Response.json({ error: 'Method not allowed.' }, { status: 405 });
  const text = await request.text();
  if (text.length > 8192) return Response.json({ error: 'Activation request is too large.' }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: 'Invalid JSON.' }, { status: 400 });
  }
  if (!Check(PluginInstallRequestSchema, body))
    return Response.json({ error: 'Expected a curated layer id, preset scope, name and hash only.' }, { status: 400 });
  if (body.scope !== 'host')
    return Response.json({ error: 'This Worker supports host presets only.' }, { status: 400 });
  const layer = catalog.layers.find(({ id }) => id === body.layer);
  if (!layer) return Response.json({ error: 'This plugin is not bundled in this Worker.' }, { status: 422 });
  const result = await withSettingsWrite(() =>
    writePreset(
      fs,
      home,
      {},
      'add-layer',
      {
        ...body,
        scope: 'host',
        definition: { packages: layer.packages },
      },
      undefined,
      [],
      path,
    ),
  );
  if ('error' in result) return Response.json(result, { status: result.conflict ? 409 : 422 });
  return Response.json({
    id: crypto.randomUUID(),
    layer: layer.id,
    state: 'succeeded',
    membershipCommitted: true,
  } satisfies PluginInstallOperation);
}
