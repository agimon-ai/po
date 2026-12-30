import { readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { parse as parseYaml, stringify } from 'yaml';

import { ConfigStoreUnavailableError, PoConfigConflictError } from '../../dataTypes/configErrors';
import {
  PO_HOST_CONFIG_STORE_CONTRACT,
  PO_SESSION_CONFIG_STORE_CONTRACT,
  PO_WORKSPACE_CONFIG_STORE_CONTRACT,
} from '../../schemas/configContract';
import type { ConfigDiagnostic, ConfigLayerName, PoConfig } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { readGlobalSettingsLayer, readPoConfig } from '../config';
import { globalPoConfigPath, layerFromText, repositoryConfigFor, type ConfigEnvironment } from '../config/core';
import { authorizeConfigEdit } from '../configAuthority';
import { configLayersOf, mergePoConfigs, parsePoConfig, valueAtKeyPath } from '../configPolicy';
import { writePoConfigValuesAsync } from '../configWriter';
import { applyPoConfigEdits } from '../configWriter/core';
import {
  applySessionConfigOverrides,
  editSessionConfigOverrides,
  readSessionConfigOverrides,
  sessionConfigOverrideAt,
  writeSessionConfigOverrides,
  type SessionConfigJournal,
} from '../sessionConfigLayer';
import type {
  ConfigChange,
  ConfigEdit,
  ConfigEditRequest,
  ConfigLayerInfo,
  ConfigResolution,
  ConfigStoreLevel,
  ConfigWriteOptions,
  ConfigWriteResult,
  GlobalConfigWriter,
  HierarchicalConfigService,
} from './type';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

const LAYERS_BY_LEVEL: Readonly<Record<ConfigStoreLevel, readonly ConfigLayerName[]>> = {
  host: ['global', 'host'],
  workspace: ['global', 'host', 'workspace'],
  session: ['global', 'host', 'workspace', 'session'],
};

export interface ConfigStoreOptions {
  readonly onNotice?: (message: string) => void;
  readonly path: ConfigPath;
  readonly level: ConfigStoreLevel;
  readonly fs: FileSystem;
  readonly context: IoContext;
  readonly homeDirectory: string;
  readonly environment: ConfigEnvironment;
  /** The workspace (or session config) root, read at each call; absent at host level. */
  readonly workspaceRoot?: string | (() => string | undefined);
  /** Whether this workspace may set `review.features`. Defaults to untrusted. */
  readonly reviewFeaturesTrusted?: () => boolean;
  /** The session journal; required at session level. */
  readonly journal?: SessionConfigJournal;
  /** The issuer write-back for the global layer, resolved at write time. */
  readonly globalWriter?: () => GlobalConfigWriter | undefined;
  /** Announces a committed write to the scope; without it only this store's own subscribers hear it. */
  readonly publish?: (change: ConfigChange) => void;
  /** Listens for writes announced in the scope, including other stores'; replaces the local listener set. */
  readonly follow?: (listener: (change: ConfigChange) => void) => () => void;
}

function dotted(keyPath: readonly string[]): string {
  return keyPath.join('.');
}

function parseDocument(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return parseYaml(text) ?? {};
  } catch {
    return undefined;
  }
}

/** The YAML a member can paste into Global settings for edits a host cannot write back itself. */
function globalPatch(edits: readonly ConfigEdit[]): { yaml: string; remove: string[] } {
  const document: Record<string, unknown> = {};
  const remove: string[] = [];
  for (const { keyPath, value } of edits) {
    if (value === undefined) {
      remove.push(dotted(keyPath));
      continue;
    }
    let cursor = document;
    for (const segment of keyPath.slice(0, -1)) {
      const next = cursor[segment];
      cursor = typeof next === 'object' && next !== null ? (next as Record<string, unknown>) : (cursor[segment] = {});
    }
    cursor[keyPath.at(-1)!] = value;
  }
  return { yaml: Object.keys(document).length > 0 ? stringify(document) : '', remove };
}

/**
 * The hierarchical config store for one server scope. Every call reads the current bytes and journal, so the
 * store holds no cached config; writes go through `authorizeConfigEdit`, strict validation, and `expectedHash`.
 */
export function createConfigStore(options: ConfigStoreOptions): HierarchicalConfigService {
  const pathService = options.path;
  const { level, fs, context, homeDirectory, environment } = options;
  const layers = LAYERS_BY_LEVEL[level];
  const listeners = new Set<(change: ConfigChange) => void>();
  const hostPath = globalPoConfigPath(homeDirectory, environment, pathService);
  const workspaceRoot = () =>
    level === 'host'
      ? undefined
      : typeof options.workspaceRoot === 'function'
        ? options.workspaceRoot()
        : options.workspaceRoot;
  const workspacePathOf = () => {
    const root = workspaceRoot();
    return root === undefined ? undefined : repositoryConfigFor(pathService, root, homeDirectory, environment);
  };
  const trusted = () => options.reviewFeaturesTrusted?.() === true;
  const writable = typeof fs.writeFile === 'function';

  const pathOf = (layer: ConfigLayerName): string | undefined =>
    layer === 'host' ? hostPath : layer === 'workspace' ? workspacePathOf() : undefined;
  const readText = (path: string | undefined) =>
    path === undefined ? Promise.resolve(undefined) : readTextIfExists(fs, path, context);
  const readGlobalText = async () =>
    (await readGlobalSettingsLayer(fs, context, { path: pathService, homeDirectory, environment })) || undefined;
  const readOverrides = () =>
    level === 'session' && options.journal
      ? readSessionConfigOverrides(options.journal)
      : Promise.resolve({ version: 1 as const, entries: [] });

  const effective = async (): Promise<PoConfig> => {
    const merged = await readPoConfig(fs, workspaceRoot() ?? homeDirectory, context, {
      path: pathService,
      homeDirectory,
      environment,
    });
    return level === 'session' ? applySessionConfigOverrides(merged, await readOverrides()) : merged;
  };

  const notify = (change: ConfigChange) => {
    if (options.publish) {
      options.publish(change);
      return;
    }
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        options.onNotice?.(`[po-config] config change listener failed: ${String(error)}`);
      }
    }
  };

  const writeFileLayer = async (request: ConfigEditRequest, path: string): Promise<ConfigWriteResult> => {
    if (!writable) return { applied: false, reason: 'read-only-host', message: 'This host cannot write config files.' };
    const before = await readText(path);
    const hash = layerFromText(path, before).hash;
    if (request.expectedHash !== undefined && request.expectedHash !== hash)
      throw new PoConfigConflictError({ filePath: path, hash });
    const fileEdits = request.edits.map(({ keyPath, value }) => ({ keyPath, value }));
    try {
      // The whole resulting document must parse strictly, and a workspace file must still merge over the host,
      // before a byte is written.
      const candidate = parsePoConfig(applyPoConfigEdits(before ?? '', path, fileEdits, { path: pathService }), path);
      if (request.layer === 'workspace')
        mergePoConfigs(parsePoConfig((await readText(hostPath)) ?? '', hostPath), candidate);
    } catch (error) {
      return {
        applied: false,
        reason: 'invalid-value',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    let written = before ?? '';
    await writePoConfigValuesAsync(
      fs,
      path,
      fileEdits,
      context,
      { path: pathService, expectedHash: hash, scope: request.layer === 'host' ? 'host' : 'repository' },
      async (output) => {
        written = output;
      },
    );
    return { applied: true, layer: request.layer, hash: layerFromText(path, written).hash };
  };

  const edit = async (request: ConfigEditRequest): Promise<ConfigWriteResult> => {
    const decision = authorizeConfigEdit(level, {
      layer: request.layer,
      keyPaths: request.edits.map(({ keyPath }) => keyPath),
      reviewFeaturesTrusted: trusted(),
      ...(request.approval ? { approval: request.approval } : {}),
    });
    if (!decision.allowed) return { applied: false, reason: decision.reason, message: decision.message };
    if (request.edits.length === 0)
      return { applied: false, reason: 'invalid-value', message: 'A config edit needs at least one key.' };
    let result: ConfigWriteResult;
    if (request.layer === 'global') {
      const writer = options.globalWriter?.();
      if (!writer) {
        const patch = globalPatch(request.edits);
        return {
          applied: false,
          reason: 'global-read-only',
          message: 'This host cannot write Global settings; apply the YAML in Global settings instead.',
          ...patch,
        };
      }
      result = { applied: true, layer: 'global', hash: (await writer.write(request.edits)).hash };
    } else if (request.layer === 'session') {
      if (!options.journal)
        return { applied: false, reason: 'unavailable', message: 'This session has no journal to hold overrides.' };
      let next;
      try {
        next = editSessionConfigOverrides(await readOverrides(), request.edits);
      } catch (error) {
        return {
          applied: false,
          reason: 'invalid-value',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      await writeSessionConfigOverrides(options.journal, next);
      result = { applied: true, layer: 'session', hash: '' };
    } else {
      const path = pathOf(request.layer);
      if (path === undefined)
        return { applied: false, reason: 'unavailable', message: `This scope has no ${request.layer} config file.` };
      result = await writeFileLayer(request, path);
    }
    if (result.applied) notify({ layer: request.layer, keys: request.edits.map(({ keyPath }) => dotted(keyPath)) });
    return result;
  };

  return {
    level,
    layers,
    effective,
    async get<T = unknown>(keyPath: readonly string[]): Promise<ConfigResolution<T>> {
      const allowed = configLayersOf(keyPath);
      const visible = (layer: ConfigLayerName) =>
        layers.includes(layer) &&
        allowed.includes(layer) &&
        !(layer === 'workspace' && keyPath[0] === 'review' && keyPath[1] === 'features' && !trusted());
      const byLayer: Partial<Record<ConfigLayerName, unknown>> = {};
      if (visible('global')) byLayer.global = valueAtKeyPath(parseDocument(await readGlobalText()), keyPath);
      if (visible('host')) byLayer.host = valueAtKeyPath(parseDocument(await readText(hostPath)), keyPath);
      if (visible('workspace'))
        byLayer.workspace = valueAtKeyPath(parseDocument(await readText(workspacePathOf())), keyPath);
      if (visible('session')) byLayer.session = sessionConfigOverrideAt(await readOverrides(), keyPath);
      for (const layer of Object.keys(byLayer) as ConfigLayerName[])
        if (byLayer[layer] === undefined) delete byLayer[layer];
      const origin = [...layers].reverse().find((layer) => byLayer[layer] !== undefined) ?? 'default';
      return { value: valueAtKeyPath(await effective(), keyPath) as T | undefined, origin, byLayer };
    },
    async inspect(): Promise<readonly ConfigLayerInfo[]> {
      const info: ConfigLayerInfo[] = [];
      const fileInfo = (
        layer: ConfigLayerName,
        path: string | undefined,
        text: string | undefined,
      ): ConfigLayerInfo => {
        const diagnostics: ConfigDiagnostic[] =
          text === undefined ? [] : parsePoConfig(text, path ?? layer, { lenient: true }).diagnostics;
        return {
          layer,
          ...(path === undefined ? {} : { path }),
          exists: text !== undefined,
          hash: path === undefined || text === undefined ? '' : layerFromText(path, text).hash,
          writable: layer === 'global' ? options.globalWriter?.() !== undefined : writable && path !== undefined,
          diagnostics,
        };
      };
      for (const layer of layers) {
        if (layer === 'global') info.push(fileInfo('global', undefined, await readGlobalText()));
        else if (layer === 'session') {
          const overrides = await readOverrides();
          info.push({
            layer,
            exists: overrides.entries.length > 0,
            hash: '',
            writable: options.journal !== undefined,
            diagnostics: [],
          });
        } else info.push(fileInfo(layer, pathOf(layer), await readText(pathOf(layer))));
      }
      return info;
    },
    edit,
    set: (layer, keyPath, value, writeOptions) => edit({ layer, edits: [{ keyPath, value }], ...writeOptions }),
    unset: (layer, keyPath, writeOptions) => edit({ layer, edits: [{ keyPath }], ...writeOptions }),
    subscribe(listener) {
      if (options.follow) return options.follow(listener);
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/**
 * A store for a mount without the context it needs: reads reject with `ConfigStoreUnavailableError`, writes refuse
 * with `message`, nothing is touched.
 */
export function unavailableConfigStore(level: ConfigStoreLevel, message: string): HierarchicalConfigService {
  const refuse = async (): Promise<ConfigWriteResult> => ({ applied: false, reason: 'unavailable', message });
  // The same error the proxy throws when nothing is bound, so callers handle "no store" one way.
  const reject = async (): Promise<never> => {
    throw new ConfigStoreUnavailableError();
  };
  return {
    level,
    layers: LAYERS_BY_LEVEL[level],
    effective: reject,
    get: reject,
    inspect: reject,
    edit: refuse,
    set: refuse,
    unset: refuse,
    subscribe: () => () => {},
  };
}

type ScopeResolver = Pick<PoServerScopeService, 'resolve'>;

function resolveStore(scope: ScopeResolver): HierarchicalConfigService {
  const store =
    scope.resolve(PO_SESSION_CONFIG_STORE_CONTRACT) ??
    scope.resolve(PO_WORKSPACE_CONFIG_STORE_CONTRACT) ??
    scope.resolve(PO_HOST_CONFIG_STORE_CONTRACT);
  if (!store) throw new ConfigStoreUnavailableError();
  return store;
}

/**
 * A config store that resolves the nearest bound store (session, then workspace, then host) on every call, so a
 * plugin can hold it across generation reloads without ever talking to a disposed binding.
 */
export function createConfigStoreProxy(scope: ScopeResolver): HierarchicalConfigService {
  return {
    get level() {
      return resolveStore(scope).level;
    },
    get layers() {
      return resolveStore(scope).layers;
    },
    // Async so a missing store rejects the returned promise instead of throwing at the call site.
    effective: async () => resolveStore(scope).effective(),
    get: async (keyPath) => resolveStore(scope).get(keyPath),
    inspect: async () => resolveStore(scope).inspect(),
    edit: async (request) => resolveStore(scope).edit(request),
    set: async (layer, keyPath, value, writeOptions) => resolveStore(scope).set(layer, keyPath, value, writeOptions),
    unset: async (layer, keyPath, writeOptions) => resolveStore(scope).unset(layer, keyPath, writeOptions),
    subscribe(listener) {
      // Bound to the store visible now; a plugin that outlives it should subscribe again from its follow handler.
      return resolveStore(scope).subscribe(listener);
    },
  };
}

export interface AcquireConfigStoreOptions {
  /** Key path every call is relative to, such as `['wake']`. */
  readonly prefix?: readonly string[];
  /** The layer `set`, `unset` and `edit` write when the call names none. Defaults to the store's own level. */
  readonly defaultWriteLayer?: ConfigLayerName;
}

/** A prefix-scoped view of the nearest config store. */
export interface ScopedConfigStore {
  readonly prefix: readonly string[];
  /** The effective value at the prefix itself. */
  value<T = unknown>(): Promise<T | undefined>;
  get<T = unknown>(keyPath?: readonly string[]): Promise<ConfigResolution<T>>;
  inspect(): Promise<readonly ConfigLayerInfo[]>;
  set(
    keyPath: readonly string[],
    value: NonNullable<ConfigEdit['value']>,
    options?: ConfigWriteOptions & { layer?: ConfigLayerName },
  ): Promise<ConfigWriteResult>;
  unset(
    keyPath: readonly string[],
    options?: ConfigWriteOptions & { layer?: ConfigLayerName },
  ): Promise<ConfigWriteResult>;
  edit(request: {
    edits: readonly ConfigEdit[];
    layer?: ConfigLayerName;
    expectedHash?: string;
    approval?: ConfigEditRequest['approval'];
  }): Promise<ConfigWriteResult>;
  subscribe(listener: (change: ConfigChange) => void): () => void;
}

/**
 * The scoped accessor factory: a prefix-relative facade over `createConfigStoreProxy(scope)`. For example
 * `acquireConfigStore(scope, { prefix: ['wake'], defaultWriteLayer: 'host' })` reads and writes `wake.*`.
 */
export function acquireConfigStore(scope: ScopeResolver, options: AcquireConfigStoreOptions = {}): ScopedConfigStore {
  const store = createConfigStoreProxy(scope);
  const prefix = [...(options.prefix ?? [])];
  const full = (keyPath: readonly string[] = []) => [...prefix, ...keyPath];
  const layerFor = (layer?: ConfigLayerName): ConfigLayerName => layer ?? options.defaultWriteLayer ?? store.level;
  const prefixKey = dotted(prefix);
  return {
    prefix,
    value: async <T>() => (await store.get<T>(prefix)).value,
    get: (keyPath) => store.get(full(keyPath)),
    inspect: () => store.inspect(),
    set: (keyPath, value, { layer, ...writeOptions } = {}) =>
      store.set(layerFor(layer), full(keyPath), value, writeOptions),
    unset: (keyPath, { layer, ...writeOptions } = {}) => store.unset(layerFor(layer), full(keyPath), writeOptions),
    edit: ({ edits, layer, ...rest }) =>
      store.edit({
        layer: layerFor(layer),
        edits: edits.map((entry) => ({ ...entry, keyPath: full(entry.keyPath) })),
        ...rest,
      }),
    subscribe: (listener) =>
      store.subscribe((change) => {
        if (prefix.length === 0 || change.keys.some((key) => key === prefixKey || key.startsWith(`${prefixKey}.`)))
          listener(change);
      }),
  };
}

export type * from './type';
