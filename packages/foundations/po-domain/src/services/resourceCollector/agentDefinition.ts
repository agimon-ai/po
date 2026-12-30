import { stringify } from 'yaml';

import type { JsonObject } from '../../types/resources';
import { toPiToolName } from '../toolNames';
import { splitFrontmatter } from './skillParse';

export const DISPATCHER_AGENT_NAME = 'agiflow-dispatcher';

const CLAUDE_MODEL_ALIASES: Record<string, string> = {
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-4-6',
  haiku: 'claude-haiku-4-5',
};

export function assertSafeAgentName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed !== name ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('\0') ||
    /[\\/]/.test(trimmed)
  ) {
    throw new Error(`Unsafe agent name: ${JSON.stringify(name)}`);
  }
  return trimmed;
}

function normalizeClaudeModel(value: unknown): unknown {
  if (typeof value === 'string') return CLAUDE_MODEL_ALIASES[value.toLowerCase()] ?? value;
  if (Array.isArray(value)) return value.map((entry) => normalizeClaudeModel(entry));
  return value;
}

/** Rewrites a Claude-authored agent definition into the form Pi loads. */
export function adaptAgentDefinition(content: string): { name: string; content: string } {
  const { attributes, body } = splitFrontmatter(content);
  const rawName = typeof attributes.name === 'string' ? attributes.name : undefined;
  if (!rawName) throw new Error('Agent definition requires a name');
  const name = assertSafeAgentName(rawName);
  const hasTools = Object.hasOwn(attributes, 'tools');
  const rawTools = Array.isArray(attributes.tools)
    ? attributes.tools.map(String)
    : typeof attributes.tools === 'string'
      ? attributes.tools
          .split(',')
          .map((tool) => tool.trim())
          .filter(Boolean)
      : [];
  const mappedTools = [...new Set(rawTools.map(toPiToolName).filter((tool): tool is string => Boolean(tool)))];
  const converted: JsonObject = {
    ...attributes,
    inheritProjectContext: true,
    inheritSkills: true,
    systemPromptMode: attributes.systemPromptMode ?? 'replace',
  };
  if (hasTools) converted.tools = Array.isArray(attributes.tools) ? mappedTools : mappedTools.join(', ');
  else delete converted.tools;
  if (converted.model !== undefined) converted.model = normalizeClaudeModel(converted.model);
  if (converted.fallbackModels !== undefined) converted.fallbackModels = normalizeClaudeModel(converted.fallbackModels);
  if (converted.memory === 'project' || converted.memory === 'user')
    converted.memory = { scope: converted.memory, path: name };
  else if (
    converted.memory !== undefined &&
    (typeof converted.memory !== 'object' || converted.memory === null || Array.isArray(converted.memory))
  )
    throw new Error('Unsupported memory declaration');
  delete converted.permissionMode;
  return { name, content: `---\n${stringify(converted).trim()}\n---\n\n${body.trimStart()}` };
}
