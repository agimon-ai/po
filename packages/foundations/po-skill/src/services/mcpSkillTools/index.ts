import type { PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { rankText } from '@agimon-ai/po-core/textRank';

import { loadSkillParameters, searchSkillsParameters } from '../../schemas/mcpSkillTools';

function text(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function skills(context: Parameters<PoHeadlessTool['execute']>[4]) {
  if (context.mcpSkills === undefined) throw new Error('Remote skill access is unavailable.');
  return context.mcpSkills;
}

/** Case-insensitive substring match on name and description; an empty query keeps everything, in order. */
export function matchSkills<T extends { name: string; description: string }>(
  skills: readonly T[],
  query?: string,
): T[] {
  const needle = query?.trim().toLocaleLowerCase();
  if (needle === undefined || needle === '') return [...skills];
  return skills.filter(({ name, description }) => `${name}\n${description}`.toLocaleLowerCase().includes(needle));
}

/** Best match first by name, then description, active before inactive; an empty query keeps everything, in order. */
export function rankSkills<T extends { name: string; description: string; active?: boolean }>(
  skills: readonly T[],
  query?: string,
): T[] {
  if (query === undefined || query.trim() === '') return [...skills];
  const ranked = rankText(
    query,
    skills.map((skill) => ({ id: skill.name, name: skill.name, doc: skill.description, skill })),
  ).map(({ skill }) => skill);
  return [...ranked.filter((skill) => skill.active !== false), ...ranked.filter((skill) => skill.active === false)];
}

/** Pinned guides are listed in the system prompt, so only a real search needs them. */
export function searchesPinned(query: string | undefined): boolean {
  return query !== undefined && query.trim() !== '';
}

export function createSearchSkillsTool(): PoHeadlessTool<typeof searchSkillsParameters> {
  return {
    name: 'search_skills',
    label: 'Search skills',
    description: 'Discover repository and active-domain skills available to this remote connection.',
    parameters: searchSkillsParameters,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, { query }, _signal, _onUpdate, context) {
      const matches = matchSkills(await skills(context).list(), query);
      return { ...text(JSON.stringify(matches)), structuredContent: { skills: matches } };
    },
  };
}

export function createSessionSearchSkillsTool(
  host: Pick<PoHeadlessHostService, 'listSkills'>,
): PoHeadlessTool<typeof searchSkillsParameters> {
  return {
    name: 'search_skills',
    label: 'Search skills',
    description: 'Search available session skills by name or description.',
    parameters: searchSkillsParameters,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    executionMode: 'parallel',
    async execute(_toolCallId, { query }) {
      const matches = rankSkills(
        host
          .listSkills({ includePinned: searchesPinned(query) })
          .map(({ name, description }) => ({ name, description })),
        query,
      );
      return { ...text(JSON.stringify(matches)), structuredContent: { skills: matches } };
    },
  };
}

export function missingSkillMessage(host: Pick<PoHeadlessHostService, 'listSkills'>, name: string): string {
  const names = host
    .listSkills({ includePinned: true })
    .map((skill) => skill.name)
    .filter((candidate) => candidate !== name);
  const matches = rankSkills(
    names.map((name) => ({ name, description: '' })),
    name,
  ).map((skill) => skill.name);
  const suggestions = (
    matches.length
      ? matches
      : names.filter((candidate) => candidate.toLowerCase().startsWith(name.toLowerCase().slice(0, 3)))
  ).slice(0, 3);
  return (
    'No skill named ' +
    name +
    ' is available in this session.' +
    (suggestions.length ? ' Active skills: ' + suggestions.join(', ') + '.' : '')
  );
}

export function createSessionLoadSkillTool(
  host: Pick<PoHeadlessHostService, 'readSkill' | 'listSkills'>,
): PoHeadlessTool<typeof loadSkillParameters> {
  return {
    // PO_LOAD_SKILL_TOOL, spelled out so the renderer rule can read it.
    name: 'load_skill',
    label: 'Load skill',
    description: 'Load the full instructions of an available session skill by exact name.',
    parameters: loadSkillParameters,
    executionMode: 'parallel',
    async execute(_toolCallId, { name }) {
      const body = host.readSkill(name);
      if (body === undefined) return { ...text(missingSkillMessage(host, name)), isError: true };
      return text(body);
    },
  };
}

export function createLoadSkillTool(): PoHeadlessTool<typeof loadSkillParameters> {
  return {
    name: 'load_skill',
    label: 'Load skill',
    description: 'Load the full Markdown instructions for an available remote skill by exact name.',
    parameters: loadSkillParameters,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, { name }, _signal, _onUpdate, context) {
      return text(await skills(context).read(name));
    },
  };
}
