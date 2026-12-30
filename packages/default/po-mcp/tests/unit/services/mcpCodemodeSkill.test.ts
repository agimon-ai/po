import { readFile } from 'node:fs/promises';

import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { expect, it } from 'vitest';

import { codemodeHowToMcp } from '../../../src/extensions/workspaces/sessions/(backend)/resource/_lib/codemode-how-to-mcp.server';

function skill(tools: unknown[]) {
  const root = { sessionTools: { snapshot: () => tools } };
  return codemodeHowToMcp(root as unknown as Parameters<typeof codemodeHowToMcp>[0], nodePackageResource);
}

it('is an always-active skill whose file stands alone and whose loaded text ends with the live catalog', async () => {
  const resource = skill([{ serverName: 'github', toolName: 'search_issues', piName: 'github_search_issues' }]);
  expect(resource).toMatchObject({ name: 'codemode-how-to-mcp', kind: 'skill' });
  expect(resource).not.toHaveProperty('when');
  const file = await readFile(new URL('../../../src/prompts/codemode-how-to-mcp/SKILL.md', import.meta.url), 'utf8');
  expect(resource.path).toBe(new URL('../../../src/prompts/codemode-how-to-mcp/SKILL.md', import.meta.url).pathname);
  expect(file).toContain('discover({ query:');
  const text = await resource.read();
  expect(text.startsWith(file.trimEnd())).toBe(true);
  expect(text).toMatch(/## Servers and tools in this session\n\n- `github` \(1\): `search_issues`\n$/u);
});

it('reads the catalog each time, so a changed session shows its new tools', async () => {
  const tools: unknown[] = [];
  const resource = skill(tools);
  const applied = await resource.read();
  expect(applied).toContain('No MCP server exposes tools');
  tools.push({ serverName: 'notion', toolName: 'search', piName: 'notion_search' });
  expect(resource.liveSkill(applied)).toEqual(await resource.read());
  expect(resource.liveSkill(applied)).toContain('- `notion` (1): `search`');
  tools.length = 0;
  expect(resource.liveSkill(applied)).toEqual(applied);
});

it('names the connected servers and tools in the description the agent sees every turn', () => {
  const tools: unknown[] = [];
  const resource = skill(tools);
  expect(resource.description).toContain('No MCP server exposes tools in this session yet.');
  tools.push(
    ...Array.from({ length: 7 }, (_, index) => ({
      serverName: 'github',
      toolName: `tool_${index}`,
      piName: `github_tool_${index}`,
    })),
    { serverName: 'linear', toolName: 'list_issues', piName: 'linear_list_issues' },
  );
  expect(resource.description).toContain(
    'Connected: github (tool_0, tool_1, tool_2, tool_3, tool_4, +2 more); linear (list_issues).',
  );
  expect(Object.getOwnPropertyDescriptor(resource, 'description')?.get).toBeTypeOf('function');
});
