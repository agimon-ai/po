import type { ContextItemDetail, ContextPromptStage, ContextToolDetail } from '../../types/contextApi';
import type { ContextItemSource, ContextSkillInventory } from '../contextProjection';
import { type CountTokens, type ToolCost, type ToolEntry, type ToolSource, tokensForTool } from '../toolInventory';

// Each live build owns a bounded set of exact schema, guidance and skill-line
// costs. Never memoize prompt text, tool access decisions or execution objects.
const TEMPLATE_BYTES = 64 * 1024;
export type ContextBuildCosts = WeakMap<object, WeakMap<CountTokens, ContextTokenTemplates>>;

export class ContextTokenTemplates {
  private readonly costs = new Map<string, number>();
  private bytes = 0;

  /** Upper bound on payload bytes (UTF-16 keys and numeric counts), not JS heap size. */
  get payloadBytes(): number {
    return this.bytes;
  }

  constructor(private readonly counter: CountTokens) {}

  readonly count = (text: string): number => {
    const cached = this.costs.get(text);
    if (cached !== undefined) {
      this.costs.delete(text);
      this.costs.set(text, cached);
      return cached;
    }
    const cost = this.counter(text);
    const size = text.length * 2 + 8;
    if (size > TEMPLATE_BYTES) return cost;
    while (this.bytes + size > TEMPLATE_BYTES) {
      const oldest = this.costs.keys().next().value!;
      this.costs.delete(oldest);
      this.bytes -= oldest.length * 2 + 8;
    }
    this.costs.set(text, cost);
    this.bytes += size;
    return cost;
  };
}

export function contextTokenTemplates(
  workspace: { readonly contextBuildCosts: ContextBuildCosts },
  build: object,
  counter: CountTokens,
): ContextTokenTemplates {
  const builds = workspace.contextBuildCosts;
  let counters = builds.get(build);
  if (!counters) builds.set(build, (counters = new WeakMap()));
  let templates = counters.get(counter);
  if (!templates) counters.set(counter, (templates = new ContextTokenTemplates(counter)));
  return templates;
}

/**
 * The prose and schema behind the projection's figures.
 *
 * Built from the same inventory in the same pass, so a detail can never
 * describe a composition the panel is not showing. Nothing is grouped here:
 * the panel already knows which mode a row sits under, and a lookup by name is
 * all a click needs.
 */

const MCP_KEY_PREFIX = 'mcp:';
const CORE_OWNER = 'pi';

/** The same join the projection makes, so a row and its detail agree on the owner. */
function ownerOf(source: ToolSource): string {
  if (source.kind === 'extension') return source.packageName ?? source.key;
  if (source.kind === 'mcp') return source.key.slice(MCP_KEY_PREFIX.length);
  return CORE_OWNER;
}

function skillSource(group: ContextSkillInventory['group']): ContextItemSource {
  if (group === 'plugins') return 'plugin';
  if (group === 'extensions') return 'extension';
  return 'core';
}

interface ContextDetailInput {
  readonly sources: readonly ToolSource[];
  readonly skills: readonly ContextSkillInventory[];
  readonly countTokens: CountTokens;
  readonly toolCosts?: ReadonlyMap<ToolEntry, ToolCost>;
  /** The assembled prompt, when the host has one to report. */
  readonly systemPrompt?: { readonly text: string; readonly tokens: number; readonly stage: ContextPromptStage };
}

export function buildContextDetail(input: ContextDetailInput): ContextItemDetail[] {
  const items: ContextItemDetail[] = [];

  for (const source of input.sources) {
    const owner = ownerOf(source);
    for (const tool of source.tools) {
      const cost = input.toolCosts?.get(tool) ?? tokensForTool(tool, input.countTokens);
      const description = tool.providerDescription ?? tool.description;
      const detail: ContextToolDetail = {
        itemKind: 'tool',
        name: tool.name,
        owner,
        source: source.kind === 'core' ? 'core' : source.kind,
        active: tool.active,
        tokens: { schemaTokens: cost.schemaTokens, promptTokens: cost.promptTokens, totalTokens: cost.totalTokens },
        ...(description ? { description } : {}),
        ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
        ...(tool.promptGuidelines?.length ? { promptGuidelines: tool.promptGuidelines } : {}),
        ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
      };
      items.push(detail);
    }
  }

  for (const skill of input.skills) {
    items.push({
      itemKind: 'skill',
      name: skill.name,
      owner: skill.owner,
      source: skillSource(skill.group),
      active: true,
      tokens: skill.promptTokens ?? 0,
      description: skill.description,
      ...(skill.filePath === undefined ? {} : { filePath: skill.filePath }),
      ...(skill.body === undefined ? {} : { body: skill.body }),
      modelInvocable: skill.modelInvocable,
    });
  }

  if (input.systemPrompt !== undefined) {
    items.push({
      itemKind: 'prompt',
      name: 'system',
      tokens: input.systemPrompt.tokens,
      stage: input.systemPrompt.stage,
      text: input.systemPrompt.text,
    });
  }

  return items;
}
