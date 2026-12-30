import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Equal } from 'effect';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';

import type { ConfigPath } from '../../types/configPath';
import type {
  PresetCreateRequest,
  PresetLayerRequest,
  PresetOperation,
  PresetReference,
  PresetRenameRequest,
  PresetWriteRequest,
  SettingsPresetsView,
  SettingsRepository,
} from '../../types/settings';
import { globalPoConfigDirectory, readPoConfigLayers } from '../config';
import { retiredConfigError, retiredConfigSibling } from '../layeredConfig/core';
import {
  composePresetsConfig,
  parseLayer,
  PRESETS_FILE,
  type LayerPackage,
  type PresetsConfig,
  type PresetsDocument,
} from '../presetConfig/core';

const io = BACKGROUND_CONTEXT;

// Host-default fallback and workspace edits can reach the same file across mounts.
let writes: Promise<unknown> = Promise.resolve();

/** Serialize settings writes and the marketplace's final clash check plus membership commit. */
export function withSettingsWrite<T>(action: () => Promise<T>): Promise<T> {
  const result = writes.then(action);
  // A rejected caller must not poison subsequent writes.
  writes = result.catch(() => undefined);
  return result;
}

function packageName(entry: string | LayerPackage): string {
  return typeof entry === 'string' ? entry : entry.name;
}

function presetsFile(path: ConfigPath, homeDirectory: string): string {
  return path.join(globalPoConfigDirectory(homeDirectory, {}, path), PRESETS_FILE);
}

/** sha256 of the file's bytes, empty when absent, as `config/core` hashes `config.yaml`. */
function hashOf(text: string | undefined): string {
  return text === undefined ? '' : sha256(text);
}

/** Explicit file sources keep the preset API independent of ambient host configuration. */
async function presetsConfig(
  path: ConfigPath,
  fs: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
  root?: string,
) {
  const files = [presetsFile(path, home), ...(root ? [path.join(root, '.po', PRESETS_FILE)] : [])];
  const sources = [];
  for (const filePath of files) {
    const retired = retiredConfigSibling(path, filePath);
    if (retired !== undefined && (await readTextIfExists(fs, retired, io)) !== undefined)
      throw retiredConfigError(retired);
    const text = await readTextIfExists(fs, filePath, io);
    if (text === undefined || !text.trim()) continue;
    const document = parseDocument(text);
    if (!document.errors.length && document.contents === null) continue;
    if (document.errors.length || !isMap(document.contents)) throw new Error(`Invalid YAML in ${filePath}.`);
    sources.push({
      filePath,
      baseDirectory: filePath === files[0] ? path.dirname(filePath) : root!,
      text,
      document: document.toJS() as PresetsDocument,
    });
  }
  return composePresetsConfig(path, sources, root ?? home, environment, (specifier) =>
    specifier
      .replace(/@[^@/]+$/u, '')
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/'),
  );
}

/** Only legacy unnamed adds follow the inherited default to its host file. */
function defaultAddsToHost(
  path: ConfigPath,
  config: PresetsConfig,
  home: string,
  file: string,
  root?: string,
): boolean {
  const name = config.defaultPreset;
  return (
    !!root &&
    config.presetSources?.[name]?.filePath === presetsFile(path, home) &&
    config.defaultPresetSource?.filePath !== file
  );
}

/** Effective presets, with the hash of the file owned by this mount. */
export async function readPresetsView(
  fs: FileSystem,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  root: string | undefined,
  path: ConfigPath,
): Promise<SettingsPresetsView> {
  const config = await presetsConfig(path, fs, homeDirectory, environment, root);
  const file = root ? path.join(root, '.po', PRESETS_FILE) : presetsFile(path, homeDirectory);
  const text = await readTextIfExists(fs, file, io);
  const host = root ? await presetsConfig(path, fs, homeDirectory, environment) : undefined;
  const view = {
    defaultPreset: config.defaultPreset,
    presets: Object.entries(config.preset).map(([name, definition]) => ({
      name,
      description: definition.description,
      layers: definition.layers.map((layer) => ({
        name: layer,
        packages: (config.layers[layer]?.packages ?? []).map(packageName),
      })),
      ...(root ? { overridesHost: !!host?.preset[name] && config.presetSources?.[name]?.filePath === file } : {}),
      ...(root && config.presetSources?.[name]?.filePath === presetsFile(path, homeDirectory)
        ? { inherited: true }
        : {}),
    })),
    alwaysIncluded: (config.default?.packages ?? []).map(packageName),
    hash: hashOf(text),
    ...(root
      ? {
          file,
          supportsExpectedHostHash: true,
          hostHash: hashOf(await readTextIfExists(fs, presetsFile(path, homeDirectory), io)),
        }
      : {}),
  };
  return {
    ...view,
    defaultHash: defaultAddsToHost(path, config, homeDirectory, file, root) ? view.hostHash! : view.hash,
  };
}

/** Defaults and admitted repository selections that would break if a preset disappeared. */
async function referencesTo(
  path: ConfigPath,
  fs: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
  file: string,
  name: string,
  repositories: readonly SettingsRepository[],
  root?: string,
): Promise<PresetReference[]> {
  const references: PresetReference[] = [];
  for (const repository of [
    { path: undefined },
    ...repositories,
    ...(root && !repositories.some((repository) => repository.path === root) ? [{ path: root }] : []),
  ]) {
    const config = await presetsConfig(path, fs, home, environment, repository.path);
    if (
      config.presetSources?.[name]?.filePath !== file &&
      !(root && repository.path === root && Object.hasOwn(config.preset, name))
    )
      continue;
    if (config.defaultPreset === name && config.defaultPresetSource) {
      const reference = { file: config.defaultPresetSource.filePath, key: 'defaultPreset' };
      if (!references.some((entry) => entry.file === reference.file && entry.key === reference.key))
        references.push(reference);
    }
    const layers = await readPoConfigLayers(fs, repository.path ?? home, io, {
      path,
      homeDirectory: home,
      environment,
    });
    if (layers.effective.selection?.preset === name) {
      references.push({
        file:
          layers.originOf(['selection', 'preset']) === 'repository'
            ? layers.repositoryFile.filePath
            : layers.globalFile.filePath,
        key: 'selection.preset',
      });
    }
  }
  return references.filter(
    (entry, index) => references.findIndex((other) => other.file === entry.file && other.key === entry.key) === index,
  );
}

/** One comment-preserving atomic edit, validated by the same composer as runtime loads. */
export async function writePreset(
  fs: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
  operation: PresetOperation,
  input: PresetWriteRequest | PresetCreateRequest | PresetRenameRequest | PresetLayerRequest,
  root: string | undefined,
  repositories: readonly SettingsRepository[] = [],
  path: ConfigPath,
): Promise<SettingsPresetsView | { error: string; conflict?: { hash: string }; references?: PresetReference[] }> {
  let file = root ? path.join(root, '.po', PRESETS_FILE) : presetsFile(path, home);
  let text = await readTextIfExists(fs, file, io);
  const expectedHostHash = 'expectedHostHash' in input ? input.expectedHostHash : undefined;
  if (expectedHostHash !== undefined) {
    if (!root || !input.name?.trim() || (operation !== 'add-layer' && operation !== 'remove-layer'))
      return { error: 'A host revision requires a named workspace layer edit.' };
    if (hashOf(await readTextIfExists(fs, presetsFile(path, home), io)) !== expectedHostHash)
      return { error: 'Your presets changed since this page loaded.', conflict: { hash: hashOf(text) } };
  }
  const defaultAdd = operation === 'add-layer' && !input.name;
  if (!defaultAdd && hashOf(text) !== input.expectedHash)
    return { error: 'Your presets changed since this page loaded.', conflict: { hash: hashOf(text) } };
  let config = await presetsConfig(path, fs, home, environment, root);
  const name = input.name || config.defaultPreset;
  // Only legacy unnamed adds follow the inherited default to its host file.
  if (defaultAdd && defaultAddsToHost(path, config, home, file, root)) {
    file = presetsFile(path, home);
    text = await readTextIfExists(fs, file, io);
    config = await presetsConfig(path, fs, home, environment);
  }
  const hash = hashOf(text);
  if (hash !== input.expectedHash) return { error: 'Your presets changed since this page loaded.', conflict: { hash } };
  // A missing file starts empty, not as `{}`: an empty flow map would make every later write one cramped line.
  const document = parseDocument(text ?? '');
  if (document.errors.length || (document.contents !== null && !isMap(document.contents)))
    return { error: `Your ${PRESETS_FILE} could not be read as YAML.` };
  // Deleting the last preset leaves `preset: {}`; the next preset should not inherit that flow style.
  const emptied = document.get('preset', true);
  if (isMap(emptied) && emptied.items.length === 0) emptied.flow = false;
  const exists = Object.hasOwn(config.preset, name);
  if (operation === 'create') {
    if (document.getIn(['preset', name]) != null) return { error: `There is already a preset named ${name}.` };
    const create = input as PresetCreateRequest;
    document.setIn(['preset', name], { description: create.description, layers: create.layers ?? [] });
  } else {
    if (!exists) return { error: `There is no preset named ${name}.` };
    if (operation === 'rename' || operation === 'delete') {
      const references = await referencesTo(path, fs, home, environment, file, name, repositories, root);
      if (references.length) return { error: `Preset ${name} is still referenced.`, references };
      if (operation === 'rename') {
        const newName = (input as PresetRenameRequest).newName;
        if (Object.hasOwn(config.preset, newName) || document.hasIn(['preset', newName]))
          return { error: `There is already a preset named ${newName}.` };
        const modes = document.get('preset', true);
        const pair = isMap(modes)
          ? modes.items.find((entry) => isScalar(entry.key) && entry.key.value === name)
          : undefined;
        // Rename the key in place so its comments, anchors and position survive.
        if (pair && isScalar(pair.key)) pair.key.value = newName;
        else document.setIn(['preset', newName], config.preset[name]);
      }
      // A tombstone hides an inherited preset, and prevents a host preset from resurfacing.
      if (root && (await presetsConfig(path, fs, home, environment)).preset[name])
        document.setIn(['preset', name], null);
      else if (operation === 'delete') document.deleteIn(['preset', name]);
    } else if (operation === 'default') document.set('defaultPreset', name);
    else {
      const { layer, definition } = input as PresetLayerRequest;
      if (operation === 'add-layer') {
        const existing = config.layers[layer];
        if (existing && definition) {
          const { baseDirectory: _base, filePath: _file, ...value } = existing;
          // The same packages are the same layer, whether listed by name or as mappings that carry options.
          const named = (entry: typeof value) => ({ ...entry, packages: entry.packages?.map(packageName) });
          if (!Equal.equals(named(value), named(parseLayer(path, layer, definition))))
            return { error: `Layer ${layer} already has a conflicting definition.` };
        }
        if (!existing) {
          if (!definition || document.hasIn(['layers', layer]))
            return { error: `Layer ${layer} has no available definition.` };
          document.setIn(['layers', layer], definition);
        }
      }
      // The workspace's own copy of a host preset. As YAML nodes: a plain object set beside existing
      // presets is not a node, so its layer list could not be found below.
      if (!document.hasIn(['preset', name])) document.setIn(['preset', name], document.createNode(config.preset[name]));
      const presetPath = ['preset', name];
      const presetNode = document.getIn(presetPath, true);
      const layersPath = isSeq(presetNode) ? presetPath : [...presetPath, 'layers'];
      const layers = document.getIn(layersPath, true);
      if (!isSeq(layers)) return { error: `Preset ${name} has no layer list.` };
      const index = layers.items.findIndex((entry) => String(entry) === layer);
      if (operation === 'add-layer' && index < 0) layers.add(layer);
      if (operation === 'remove-layer') {
        for (let index = layers.items.length - 1; index >= 0; index--) {
          if (String(layers.items[index]) === layer) layers.delete(index);
        }
      }
    }
  }
  await writeFileAtomic(fs, file, document.toString(), io, path);
  try {
    // Validate host edits against every admitted repository they might affect before accepting them.
    await presetsConfig(path, fs, home, environment);
    for (const repository of repositories) await presetsConfig(path, fs, home, environment, repository.path);
    const view = await readPresetsView(fs, home, environment, root, path);
    return { ...view, writtenFile: file };
  } catch (error) {
    if (text === undefined) getOrThrow(await fs.remove(file, { force: true }, io));
    else await writeFileAtomic(fs, file, text, io, path);
    return { error: `Po left ${PRESETS_FILE} as it was: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Backward-compatible host default write, using the same transaction as other preset edits. */
export async function writeDefaultPreset(
  path: ConfigPath,
  fs: FileSystem,
  home: string,
  environment: Record<string, string | undefined>,
  name: string,
  expectedHash: string,
) {
  return writePreset(
    fs,
    home,
    environment,
    'default',
    { scope: 'host', name, expectedHash },
    undefined,
    undefined,
    path,
  );
}
