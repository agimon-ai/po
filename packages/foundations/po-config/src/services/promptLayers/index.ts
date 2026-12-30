import {
  ModelPromptConflictError,
  type ModelPromptOverride,
  type ModelPromptScope,
} from '@agimon-ai/po-core/modelPrompts';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import { PoConfigConflictError } from '../../dataTypes/configErrors';
import type { HostConfigService, PromptOverrideConfig, WorkspaceConfigService } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { layerFromText } from '../config/core';
import { writePoConfigValuesAsync, type PoConfigEdit } from '../configWriter';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** One raw config file's prompt overrides. `hash` is what a write must prove it read. */
export interface PromptLayer {
  readonly path: string;
  readonly hash: string;
  readonly overrides: Readonly<Record<string, ModelPromptOverride>>;
  /** The file did not parse, so no override from it applies. Never contains file values. */
  readonly error?: string;
}

export interface PromptLayers {
  readonly host?: PromptLayer;
  readonly workspace?: PromptLayer;
}

export interface PromptLayerDeps {
  readonly path: ConfigPath;
  readonly fs: FileSystem;
  readonly ioContext: IoContext;
  /** The person's own config. Resolved late, since config services may bind after this one. */
  readonly host: () => HostConfigService | undefined;
  /** This session's workspace config, absent outside a workspace. */
  readonly workspace: () => WorkspaceConfigService | undefined;
}

const EMPTY: Readonly<Record<string, ModelPromptOverride>> = Object.freeze({});

function overridesOf(
  prompts: Record<string, PromptOverrideConfig> | undefined,
): Readonly<Record<string, ModelPromptOverride>> {
  if (!prompts) return EMPTY;
  const result: Record<string, ModelPromptOverride> = {};
  for (const [id, entry] of Object.entries(prompts))
    result[id] = {
      mode: entry.mode,
      template: entry.template,
      ...(entry.baseVersion === undefined ? {} : { baseVersion: entry.baseVersion }),
    };
  return Object.freeze(result);
}

/**
 * Reads prompt overrides from the raw host and workspace files (never the merged view) and writes them as leaf
 * edits with `expectedHash`, checked inside the writer's per-file queue. Parsed overrides are cached by file hash.
 */
export function createPromptLayers(deps: PromptLayerDeps) {
  const path = deps.path;
  const cache = new Map<string, PromptLayer>();
  const readLayer = async (
    service: HostConfigService | WorkspaceConfigService | undefined,
  ): Promise<PromptLayer | undefined> => {
    if (!service) return undefined;
    let source: Awaited<ReturnType<HostConfigService['read']>>;
    try {
      source = await service.read({ lenient: true });
    } catch {
      const text = await deps.fs.readTextFile(service.path, deps.ioContext).then(
        (result) => (result.ok ? result.value : undefined),
        () => undefined,
      );
      return {
        path: service.path,
        hash: layerFromText(service.path, text).hash,
        overrides: EMPTY,
        error: 'The config file does not parse, so its prompt overrides are ignored.',
      };
    }
    const hash = layerFromText(source.path, source.text).hash;
    const key = `${source.path}\u0000${hash}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const layer: PromptLayer = { path: source.path, hash, overrides: overridesOf(source.settings.prompts) };
    if (cache.size > 16) cache.clear();
    cache.set(key, layer);
    return layer;
  };

  return {
    async read(): Promise<PromptLayers> {
      const [host, workspace] = await Promise.all([readLayer(deps.host()), readLayer(deps.workspace())]);
      return { ...(host ? { host } : {}), ...(workspace ? { workspace } : {}) };
    },
    /** One write per call: set the override's leaves, or remove the whole entry for `null`. */
    async write(
      scope: ModelPromptScope,
      id: string,
      value: (Omit<ModelPromptOverride, 'baseVersion'> & { readonly baseVersion: number }) | null,
      expectedHash: string,
    ): Promise<void> {
      const service = scope === 'host' ? deps.host() : deps.workspace();
      if (!service) throw new Error(`There is no ${scope} config file in this session.`);
      const edits: PoConfigEdit[] =
        value === null
          ? [{ keyPath: ['prompts', id] }]
          : [
              { keyPath: ['prompts', id, 'mode'], value: value.mode },
              { keyPath: ['prompts', id, 'template'], value: value.template },
              { keyPath: ['prompts', id, 'baseVersion'], value: value.baseVersion },
            ];
      try {
        await writePoConfigValuesAsync(deps.fs, service.path, edits, deps.ioContext, {
          path,
          scope: scope === 'host' ? 'host' : 'repository',
          expectedHash,
        });
      } catch (error) {
        if (error instanceof PoConfigConflictError) throw new ModelPromptConflictError();
        throw error;
      }
      cache.clear();
    },
  };
}

export type PromptLayerStore = ReturnType<typeof createPromptLayers>;
