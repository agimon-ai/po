import { readFile } from 'node:fs/promises';

import type { PoMcpPluginContext, PoMcpSkill } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { describe, expect, it } from 'vitest';

import declaration from '../src/extensions/workspaces/sessions/(backend)/skill/help-how-to-runner.mcp';

const context = {
  services: {
    get: (id: string) => (id === PO_PACKAGE_RESOURCE_SERVICE ? nodePackageResource : undefined),
  },
} as unknown as PoMcpPluginContext;
const skill = (typeof declaration === 'function' ? declaration(context) : declaration) as PoMcpSkill;

describe('explicit remote runner guidance', () => {
  it('declares a named lazy skill rather than a local registration', () => {
    expect(skill.name).toBe('help-how-to-runner');
    expect(skill.description).not.toBe('');
    expect(skill.read).toBeTypeOf('function');
    expect(skill).not.toHaveProperty('tools');
    expect(skill).not.toHaveProperty('moduleUrl');
  });

  it('reads the explicitly selected packaged guidance without inferred fallback', async () => {
    const expected = await readFile(new URL('../src/prompts/help-how-to-runner/SKILL.md', import.meta.url), 'utf8');

    expect(expected.trim()).not.toBe('');
    expect(await skill.read({} as Parameters<PoMcpSkill['read']>[0])).toBe(expected);
  });
});
