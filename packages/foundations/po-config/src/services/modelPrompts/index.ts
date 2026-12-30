import {
  MODEL_PROMPT_ID,
  type ModelPromptComposition,
  type ModelPromptContext,
  type ModelPromptDefinition,
  type ModelPromptOverride,
  type ModelPromptScope,
  type ModelPromptService,
  type ModelPromptStatus,
  type ModelPromptView,
} from '@agimon-ai/po-core/modelPrompts';

import { createPromptTemplates } from '../inputTemplate';
import type { PromptLayers, PromptLayerStore } from '../promptLayers';

export interface ModelPromptServiceDeps {
  readonly templates?: ReturnType<typeof createPromptTemplates>;
  readonly layers: PromptLayerStore;
  /** False on hosts where config files cannot be written. */
  readonly writable: boolean;
  readonly warn?: (message: string) => void;
}

type AnyDefinition = ModelPromptDefinition<any>;

function winner(
  layers: PromptLayers,
  id: string,
): { source: 'host' | 'workspace'; override: ModelPromptOverride } | undefined {
  const host = layers.host?.overrides[id];
  if (host) return { source: 'host', override: host };
  const workspace = layers.workspace?.overrides[id];
  return workspace ? { source: 'workspace', override: workspace } : undefined;
}

function overridesFor(layers: PromptLayers, id: string) {
  const host = layers.host?.overrides[id];
  const workspace = layers.workspace?.overrides[id];
  return { ...(host ? { host } : {}), ...(workspace ? { workspace } : {}) };
}

/**
 * The session's prompt service. Definitions live on this instance, so each session (and each rebinding)
 * starts empty and consumers register again through `scope.follow`.
 */
export function createModelPromptService(deps: ModelPromptServiceDeps): ModelPromptService {
  const { composePrompt, validatePromptTemplate } = deps.templates ?? createPromptTemplates();
  const registry = new Map<string, AnyDefinition>();
  const warn = deps.warn ?? (() => {});

  const statusOf = (definition: AnyDefinition, layers: PromptLayers): ModelPromptStatus => {
    const top = winner(layers, definition.id);
    const checked = top
      ? validatePromptTemplate(top.override.template, definition.variables, definition.sample)
      : undefined;
    const stale = top?.override.baseVersion !== undefined && top.override.baseVersion < definition.version;
    return {
      id: definition.id,
      version: definition.version,
      description: definition.description,
      ...(definition.gate ? { gate: definition.gate } : {}),
      source: top ? top.source : 'default',
      ...(top ? { mode: top.override.mode } : {}),
      ...(stale ? { stale: true } : {}),
      ...(checked && !checked.ok ? { invalid: checked.error } : {}),
    };
  };

  const definitionOf = (id: string): AnyDefinition => {
    const definition = registry.get(id);
    if (!definition)
      throw new Error(
        `Unknown prompt id ${JSON.stringify(id)}. Known: ${[...registry.keys()].sort().join(', ') || 'none'}.`,
      );
    return definition;
  };

  return {
    register(definitions) {
      const added: AnyDefinition[] = [];
      for (const definition of definitions) {
        if (!MODEL_PROMPT_ID.test(definition.id)) {
          warn(`Prompt id ${JSON.stringify(definition.id)} is not a dotted lowercase id and was not registered.`);
          continue;
        }
        const existing = registry.get(definition.id);
        if (existing && existing !== definition) {
          warn(
            `Prompt ${definition.id} was registered twice; keeping version ${Math.max(existing.version, definition.version)}.`,
          );
          if (existing.version >= definition.version) continue;
        }
        registry.set(definition.id, definition);
        added.push(definition);
      }
      return () => {
        for (const definition of added) if (registry.get(definition.id) === definition) registry.delete(definition.id);
      };
    },
    async list() {
      const layers = await deps.layers.read();
      return [...registry.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((definition) => statusOf(definition, layers));
    },
    async read(id) {
      const definition = definitionOf(id);
      const layers = await deps.layers.read();
      const status = statusOf(definition, layers);
      const host = layers.host?.overrides[id];
      const workspace = layers.workspace?.overrides[id];
      const effective = composePrompt(definition, definition.sample, overridesFor(layers, id));
      const view: ModelPromptView = {
        ...status,
        variables: [...definition.variables],
        sample: structuredClone(definition.sample) as ModelPromptContext,
        defaultTemplate: definition.defaultTemplate,
        lockedSample: definition.locked(definition.sample),
        host: { hash: layers.host?.hash ?? '', ...(host ? { override: { ...host } } : {}) },
        ...(layers.workspace
          ? { workspace: { hash: layers.workspace.hash, ...(workspace ? { override: { ...workspace } } : {}) } }
          : {}),
        effective,
        ...(status.stale
          ? {
              staleNote: `The override was written for version ${winner(layers, id)?.override.baseVersion} and the default is now version ${definition.version}. It still applies. Compare it with defaultTemplate and update baseVersion when it is current.`,
            }
          : {}),
      };
      return view;
    },
    async compose<C extends ModelPromptContext>(
      definition: ModelPromptDefinition<C>,
      context: C,
    ): Promise<ModelPromptComposition> {
      let layers: PromptLayers = {};
      try {
        layers = await deps.layers.read();
      } catch {
        warn(`Prompt overrides could not be read for ${definition.id}; the default ran.`);
      }
      const result = composePrompt(definition, context, overridesFor(layers, definition.id));
      if (result.warning) warn(result.warning);
      return result;
    },
    validate(definition, template) {
      return validatePromptTemplate(template, definition.variables, definition.sample);
    },
    writable: deps.writable,
    async write(scope: ModelPromptScope, id, value, expectedHash) {
      if (!deps.writable)
        throw new Error('This host cannot write config files, so prompt overrides cannot be changed here.');
      const definition = definitionOf(id);
      if (value !== null) {
        if (value.mode !== 'append' && value.mode !== 'replace') throw new Error('mode must be append or replace.');
        const checked = validatePromptTemplate(value.template, definition.variables, definition.sample);
        if (!checked.ok) throw new Error(checked.error);
      }
      await deps.layers.write(
        scope,
        id,
        value === null ? null : { mode: value.mode, template: value.template, baseVersion: definition.version },
        expectedHash,
      );
    },
  };
}
