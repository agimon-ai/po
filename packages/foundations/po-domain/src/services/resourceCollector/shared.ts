import { parseSkillRelations } from '@agimon-ai/po-core/skills';
import { stringify } from 'yaml';

import type { JsonObject, NamedResource } from '../../types/resources';
import { DISPATCHER_AGENT_NAME } from './agentDefinition';
import { skillName } from './skillParse';
const DISPATCHER_TOOLS = ['read', 'grep', 'find', 'ls', 'bash', 'launch_workflow', 'list_workflows'];
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalJson(value: unknown): string {
  const normalize = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(normalize);
    if (!isJsonObject(candidate)) return candidate;
    return Object.fromEntries(
      Object.entries(candidate)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)]),
    );
  };
  return JSON.stringify(normalize(value));
}

/** Parse once with the whole-file digest read. Links are data, never filesystem reads. */
export function skillMetadata(
  content: string,
  filePath: string,
): Pick<NamedResource, 'name' | 'description' | 'relations' | 'skillLinks' | 'diagnostics'> {
  const { attributes, relations, skillLinks, diagnostics } = parseSkillRelations(content);
  return {
    name: skillName(filePath, attributes),
    ...(typeof attributes.description === 'string' ? { description: attributes.description.trim() } : {}),
    relations,
    skillLinks,
    diagnostics,
  };
}

export function dispatcherAgentSource(): string {
  const attributes: JsonObject = {
    name: DISPATCHER_AGENT_NAME,
    description: 'Selects and launches Agiflow workflows for one loop pass without implementing the work.',
    thinking: 'high',
    systemPromptMode: 'replace',
    inheritProjectContext: true,
    inheritSkills: true,
    tools: DISPATCHER_TOOLS.join(', '),
    // No feature extension is named here. Team inherits the ordered child
    // composition projected from the selected layers for every helper process.
    defaultContext: 'fresh',
    defaultProgress: false,
  };
  const body = [
    'You are the Agiflow workflow dispatcher.',
    'Reason about the supplied dispatch context and launch eligible workflows.',
    'Launch workflows without monitoring them. After dispatching, report and exit.',
    'Follow the task restrictions exactly. Do not implement jobs or edit repository files.',
  ].join('\n');
  return `---\n${stringify(attributes).trim()}\n---\n\n${body}\n`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches a resource name against a subset filter. Undefined keeps everything. */
export function keepsName(allowed: string[] | undefined, name: string): boolean {
  if (!allowed) return true;
  return allowed.some((pattern) =>
    pattern.includes('*')
      ? new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`).test(name)
      : pattern === name,
  );
}
