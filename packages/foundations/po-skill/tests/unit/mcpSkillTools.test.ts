import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import {
  createLoadSkillTool,
  createSessionLoadSkillTool,
  createSearchSkillsTool,
  createSessionSearchSkillsTool,
} from '../../src/services/mcpSkillTools';

function context(skills?: PoHeadlessExecutionContext['mcpSkills']) {
  return { mcpSkills: skills } as PoHeadlessExecutionContext;
}

describe('session skill search', () => {
  const available = [
    { name: 'release', description: 'Prepare a shipment', body: '# Private', path: '/private/SKILL.md' },
    { name: 'testing', description: 'Run focused checks', body: '# Tests', path: '/tests/SKILL.md' },
  ];

  it.each([
    ['name word', ' RELEASE ', [available[0]]],
    ['description substring', ' FOCUSED ', [available[1]]],
    ['omitted query', undefined, available],
    ['empty query', '', available],
    ['whitespace query', '   ', available],
    ['no matches', 'missing', []],
  ])('returns metadata only for %s', async (_label, query, expected) => {
    const tool = createSessionSearchSkillsTool({ listSkills: () => available });
    const matches = expected.map(({ name, description }) => ({ name, description }));
    await expect(tool.execute('call', { query }, undefined, undefined, context())).resolves.toEqual({
      content: [{ type: 'text', text: JSON.stringify(matches) }],
      structuredContent: { skills: matches },
    });
  });

  it('reads the live host catalog on every search', async () => {
    const listSkills = vi.fn().mockReturnValueOnce([available[0]]).mockReturnValueOnce([available[1]]);
    const tool = createSessionSearchSkillsTool({ listSkills });
    for (const skill of available) {
      const { name, description } = skill;
      await expect(tool.execute('call', {}, undefined, undefined, context())).resolves.toMatchObject({
        structuredContent: { skills: [{ name, description }] },
      });
    }
    expect(listSkills).toHaveBeenCalledTimes(2);
  });
});

describe('remote skill tools', () => {
  it('searches the grant-filtered skill catalog without loading content', async () => {
    const available = [
      { name: 'release', description: 'Prepare a release' },
      { name: 'testing', description: 'Run focused checks' },
    ];
    const list = vi.fn(async () => available);
    const read = vi.fn();
    const tool = createSearchSkillsTool();
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });

    await expect(tool.execute('call', {}, undefined, undefined, context({ list, read }))).resolves.toEqual({
      content: [{ type: 'text', text: JSON.stringify(available) }],
      structuredContent: { skills: available },
    });
    await expect(
      tool.execute('call', { query: 'RELEASE' }, undefined, undefined, context({ list, read })),
    ).resolves.toEqual({
      content: [{ type: 'text', text: JSON.stringify([{ name: 'release', description: 'Prepare a release' }]) }],
      structuredContent: { skills: [{ name: 'release', description: 'Prepare a release' }] },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('loads only the exact skill name through the remote capability', async () => {
    const read = vi.fn(async (name: string) => `# ${name}`);
    const tool = createLoadSkillTool();
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });

    await expect(
      tool.execute('call', { name: 'release' }, undefined, undefined, context({ list: async () => [], read })),
    ).resolves.toEqual({
      content: [{ type: 'text', text: '# release' }],
    });
    expect(read).toHaveBeenCalledWith('release');
  });

  it('fails closed outside a remote MCP invocation', async () => {
    await expect(createSearchSkillsTool().execute('call', {}, undefined, undefined, context())).rejects.toThrow(
      'Remote skill access is unavailable.',
    );
    await expect(
      createLoadSkillTool().execute('call', { name: '../secret' }, undefined, undefined, context()),
    ).rejects.toThrow('Remote skill access is unavailable.');
  });
});

it('suggests only live names and never loads an alternative or suggests on denial', async () => {
  const readSkill = vi
    .fn()
    .mockReturnValueOnce(undefined)
    .mockImplementationOnce(() => {
      throw new Error('access denied');
    });
  const listSkills = vi.fn().mockReturnValue([{ name: 'release', description: 'private' }]);
  const tool = createSessionLoadSkillTool({ readSkill, listSkills });
  const load = () => tool.execute('call', { name: 'releas' }, undefined, undefined, context());
  await expect(load()).resolves.toMatchObject({
    isError: true,
    content: [{ text: 'No skill named releas is available in this session. Active skills: release.' }],
  });
  await expect(load()).rejects.toThrow('access denied');
  expect(listSkills).toHaveBeenCalledTimes(1);
  expect(readSkill.mock.calls).toEqual([['releas'], ['releas']]);
});
