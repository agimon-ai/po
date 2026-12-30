import type { PackageAttribution } from '@agimon-ai/po-core/contextProjection';
import { describe, expect, it } from 'vitest';

import type { ContextSkillInventory as SkillEntry } from '../../../src/services/contextProjection';
import {
  projectContext,
  readProjectedSelection,
  type ContextToolSource,
} from '../../../src/services/contextProjection';

// One token per character, so every figure below is checkable by hand.
const countTokens = (text: string): number => text.length;

const TEAM: PackageAttribution = { kind: 'preset', name: 'copilot', layer: 'team' };
const DEV: PackageAttribution = { kind: 'domain', name: 'development' };

function source(overrides: Partial<ContextToolSource> & Pick<ContextToolSource, 'key' | 'kind'>): ContextToolSource {
  return { label: overrides.key, tools: [], ...overrides };
}

function tool(name: string, active = true) {
  return { name, description: 'd', active };
}

function skill(overrides: Partial<SkillEntry> & Pick<SkillEntry, 'name' | 'owner' | 'group'>): SkillEntry {
  return {
    description: 'd',
    filePath: '/x/SKILL.md',
    modelInvocable: true,
    ...overrides,
  };
}

function project(input: Partial<Parameters<typeof projectContext>[0]> = {}) {
  return projectContext({
    revision: 1,
    preset: 'copilot',
    groups: [],
    domains: [],
    sources: [],
    skills: [],
    attribution: {},
    countTokens,
    ...input,
  });
}

describe('projectContext', () => {
  it('orders shared attribution after domains and before core without duplicating skills', () => {
    const result = project({
      preset: 'copilot',
      domains: ['development'],
      skills: [
        skill({
          name: 'shared-skill',
          owner: 'fixture',
          group: 'extensions',
          contextAttribution: { kind: 'shared', name: 'po:shared', label: 'shared' },
        }),
        skill({
          name: 'mode-skill',
          owner: 'fixture',
          group: 'extensions',
          contextAttribution: { kind: 'mode', name: 'plan' },
        }),
        skill({ name: 'core-skill', owner: 'fixture', group: 'extensions' }),
      ],
    });
    expect(result.groups.map((group) => group.kind)).toEqual(['preset', 'mode', 'domain', 'shared', 'core']);
    expect(result.groups.find((group) => group.kind === 'shared')).toMatchObject({
      id: 'po:shared',
      label: 'shared',
      items: [{ name: 'shared-skill' }],
    });
    expect(result.groups.flatMap((group) => group.items).filter((item) => item.name === 'shared-skill')).toHaveLength(
      1,
    );
  });

  it('files a layer package under the preset that admitted it', () => {
    const result = project({
      sources: [
        source({
          key: '/x/pi.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-team',
          tools: [tool('subagent')],
        }),
      ],
      attribution: { '@agimon-ai/po-team': TEAM },
    });

    expect(result.groups.map((group) => [group.kind, group.id])).toEqual([['preset', 'copilot']]);
    expect(result.groups[0]?.items.map((item) => item.name)).toEqual(['subagent']);
  });

  it('files a conditionally gated tool under the mode that controls it', () => {
    const result = project({
      sources: [
        source({
          key: '/x/plan.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-plan',
          tools: [
            {
              ...tool('write_plan', false),
              contextAttribution: { kind: 'mode', name: 'plan', label: 'Plan' },
            },
          ],
        }),
      ],
      attribution: { '@agimon-ai/po-plan': TEAM },
    });

    expect(result.groups.find((group) => group.kind === 'mode')).toMatchObject({
      id: 'plan',
      label: 'Plan',
      items: [expect.objectContaining({ name: 'write_plan', active: false })],
    });
    expect(result.groups.find((group) => group.kind === 'preset')?.items).toEqual([]);
  });
  it('files a domain plugin skill under its domain', () => {
    const result = project({
      skills: [skill({ name: 'po-review', owner: 'testing', group: 'plugins', promptTokens: 40 })],
      attribution: { testing: { kind: 'domain', name: 'testing' } },
    });
    const domain = result.groups.find((group) => group.kind === 'domain');

    expect(domain?.id).toBe('testing');
    expect(domain?.items[0]).toMatchObject({ name: 'po-review', itemKind: 'skill', source: 'plugin', tokens: 40 });
  });

  // The failure this guards is silent: an unattributed tool that vanished would
  // still be costing context while the total claimed otherwise.
  it('keeps an unattributed tool visible under core', () => {
    const result = project({
      sources: [
        source({ key: '/y/pi.mjs', kind: 'extension', packageName: '@scope/unknown', tools: [tool('mystery')] }),
      ],
    });
    const core = result.groups.find((group) => group.kind === 'core');

    expect(core?.items.map((item) => item.name)).toEqual(['mystery']);
    expect(result.totalTokens).toBeGreaterThan(0);
  });

  it('puts Pi builtins under core without needing attribution', () => {
    const result = project({ sources: [source({ key: 'core', kind: 'core', tools: [tool('read')] })] });

    expect(result.groups.find((group) => group.kind === 'core')?.items[0]).toMatchObject({
      name: 'read',
      source: 'core',
    });
  });

  it('orders rows extension, then mcp, then plugin', () => {
    const result = project({
      sources: [
        source({ key: 'mcp:scaffold', kind: 'mcp', label: 'scaffold', tools: [tool('scaffold_list')] }),
        source({
          key: '/x/pi.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-team',
          tools: [tool('subagent')],
        }),
      ],
      skills: [skill({ name: 'writing', owner: 'blog', group: 'plugins' })],
      attribution: {
        '@agimon-ai/po-team': { kind: 'domain', name: 'development' },
        scaffold: { kind: 'domain', name: 'development' },
        blog: { kind: 'domain', name: 'development' },
      },
    });

    expect(result.groups.find((group) => group.id === 'development')?.items.map((item) => item.source)).toEqual([
      'extension',
      'mcp',
      'plugin',
    ]);
  });

  it('subtotals each group and totals the composition', () => {
    const result = project({
      sources: [
        source({
          key: '/x/pi.mjs',
          kind: 'extension',
          packageName: '@agimon-ai/po-team',
          tools: [tool('subagent')],
        }),
      ],
      skills: [skill({ name: 'review', owner: 'testing', group: 'plugins', promptTokens: 40 })],
      attribution: { '@agimon-ai/po-team': TEAM, testing: { kind: 'domain', name: 'testing' } },
    });
    const major = result.groups.find((group) => group.id === 'copilot');

    expect(major?.tokens).toBe(major?.items.reduce((sum, item) => sum + item.tokens, 0));
    expect(result.totalTokens).toBe(result.groups.reduce((sum, group) => sum + group.tokens, 0));
  });

  // An active mode that costs nothing is a useful fact; a missing row reads as
  // a bug in the surface rather than as an answer.
  it('shows an active mode that brought nothing', () => {
    const result = project({ groups: [{ id: 'plan', label: 'plan', kind: 'mode' }] });

    expect(result.groups.map((group) => group.id)).toEqual(['copilot', 'plan']);
    expect(result.groups.every((group) => group.items.length === 0)).toBe(true);
    expect(result.totalTokens).toBe(0);
  });

  it('orders groups preset, mode, domain, then core', () => {
    const result = project({
      groups: [{ id: 'plan', label: 'plan', kind: 'mode' }],
      sources: [
        source({ key: 'core', kind: 'core', tools: [tool('read')] }),
        source({ key: '/d/pi.mjs', kind: 'extension', packageName: '@scope/dev', tools: [tool('scaffold')] }),
      ],
      attribution: { '@scope/dev': DEV },
    });

    expect(result.groups.map((group) => group.kind)).toEqual(['preset', 'mode', 'domain', 'core']);
  });

  // Pi builds the prompt from its active tools, so a gated one is not sent and
  // costs nothing yet. Counting it would overstate the bill; hiding it would
  // lose the answer to "what would turning this on cost me".
  it('keeps a gated tool out of the total but still prices it', () => {
    const result = project({
      sources: [source({ key: 'core', kind: 'core', tools: [tool('write', false)] })],
    });
    const core = result.groups.find((group) => group.kind === 'core');

    expect(core?.items[0]).toMatchObject({ name: 'write', active: false });
    expect(core?.items[0]?.tokens).toBeGreaterThan(0);
    expect(core?.tokens).toBe(0);
    expect(core?.inactiveTokens).toBe(core?.items[0]?.tokens);
    expect(result.totalTokens).toBe(0);
    expect(result.inactiveTokens).toBeGreaterThan(0);
  });

  it('separates what is being paid for from what is merely loaded', () => {
    const result = project({
      sources: [source({ key: 'core', kind: 'core', tools: [tool('read'), tool('narrate', false)] })],
    });
    const core = result.groups.find((group) => group.kind === 'core');
    const read = core?.items.find((item) => item.name === 'read');

    expect(core?.tokens).toBe(read?.tokens);
    expect(result.totalTokens).toBe(read?.tokens);
    expect(result.inactiveTokens).toBe(core?.items.find((item) => item.name === 'narrate')?.tokens);
  });

  it('stamps the selection, version, revision, and estimator it was built with', () => {
    expect(project({ revision: 7, profile: 'writer', domains: ['default'] })).toMatchObject({
      version: 1,
      revision: 7,
      selection: { preset: 'copilot', domains: ['default'], profile: 'writer' },
      estimator: 'gpt-tokenizer',
    });
  });
  it.each(['saved', null] as const)('records requested profile %s when supplied', (requestedProfile) => {
    expect(project({ requestedProfile }).selection).toEqual({ preset: 'copilot', domains: [], requestedProfile });
  });

  it('omits requestedProfile when no requested profile marker is supplied', () => {
    expect(project().selection).not.toHaveProperty('requestedProfile');
  });
});

describe('readProjectedSelection', () => {
  it.each(['saved', null, undefined] as const)(
    'reads requested profile %s without requiring a new version',
    (requestedProfile) => {
      const selection = {
        preset: 'copilot',
        domains: ['default'],
        profile: 'writer',
        ...(requestedProfile === undefined ? {} : { requestedProfile }),
      };
      expect(readProjectedSelection({ selection })).toEqual(selection);
    },
  );

  it.each([false, 5, {}, []])(
    'ignores malformed requested profile %j on an otherwise valid record',
    (requestedProfile) => {
      expect(readProjectedSelection({ selection: { preset: 'copilot', domains: [], requestedProfile } })).toEqual({
        preset: 'copilot',
        domains: [],
        profile: undefined,
      });
    },
  );

  it('keeps an absent profile authoritative instead of inheriting an older one', () => {
    expect(readProjectedSelection({ selection: { preset: 'copilot', domains: [] } })).toEqual({
      preset: 'copilot',
      domains: [],
      profile: undefined,
    });
  });

  it.each([
    null,
    [],
    {},
    { selection: null },
    { selection: { domains: [] } },
    { selection: { preset: 'copilot', domains: [1] } },
    { selection: { preset: 'copilot', domains: [], profile: null } },
  ])('rejects invalid projection %j', (data) => {
    expect(readProjectedSelection(data)).toBeUndefined();
  });
});

describe('MCP attribution', () => {
  // `label` is display text like `scaffold · mcp`. Joining or grouping on it
  // would invent an owner that matches nothing and reads as a stray suffix.
  it('owns an MCP tool by its server name, not its display label', () => {
    const result = project({
      sources: [source({ key: 'mcp:scaffold', kind: 'mcp', label: 'scaffold · mcp', tools: [tool('scaffold_list')] })],
      attribution: { scaffold: { kind: 'domain', name: 'development' } },
    });
    const domain = result.groups.find((group) => group.id === 'development');

    expect(domain?.items[0]).toMatchObject({ name: 'scaffold_list', source: 'mcp', owner: 'scaffold' });
  });

  it('keeps an unattributed MCP server out of the extension buckets', () => {
    const result = project({
      sources: [source({ key: 'mcp:lonely', kind: 'mcp', label: 'lonely · mcp', tools: [tool('lonely_call')] })],
    });
    const core = result.groups.find((group) => group.kind === 'core');

    expect(core?.items[0]).toMatchObject({ source: 'mcp', owner: 'lonely' });
  });

  it('names Pi itself as the owner of its builtins', () => {
    const result = project({
      sources: [source({ key: 'core', kind: 'core', label: 'pi · core', tools: [tool('read')] })],
    });

    expect(result.groups.find((group) => group.kind === 'core')?.items[0]).toMatchObject({ owner: 'pi' });
  });

  // The prompt carries every tool snippet and skill listing the groups already
  // price, so adding it to the total would bill that text twice.
  it('reports the system prompt without folding it into the total', () => {
    const priced = project({
      sources: [source({ key: 'core', kind: 'core', label: 'pi · core', tools: [tool('read')] })],
    });
    const result = project({
      sources: [source({ key: 'core', kind: 'core', label: 'pi · core', tools: [tool('read')] })],
      systemPrompt: { tokens: 9300, stage: 'effective' },
    });

    expect(result.systemPrompt).toEqual({ tokens: 9300, stage: 'effective' });
    expect(result.totalTokens).toBe(priced.totalTokens);
    expect(result.groups.flatMap((group) => group.items).map((item) => item.name)).toEqual(['read']);
  });

  it('prices one request as the prompt plus active tool schemas, counting prompt prose once', () => {
    const result = project({
      sources: [
        source({
          key: 'core',
          kind: 'core',
          tools: [{ ...tool('read'), promptSnippet: 'snip' }, tool('write', false)],
        }),
      ],
      systemPrompt: { tokens: 100, stage: 'effective' },
    });
    const read = result.groups.flatMap((group) => group.items).find((item) => item.name === 'read');

    // The snippet is already inside the prompt text, and the inactive tool is not sent.
    expect(result.requestTokens).toBe(100 + (read?.tokens ?? 0) - 'snip'.length);
  });

  it('uses the provider declaration rather than the discovery catalog for schema costs', () => {
    const parameters = { type: 'object' };
    const exec = { ...tool('exec'), description: 'rich catalog', providerDescription: 'discover()', parameters };
    const result = project({
      sources: [source({ key: 'plugin', kind: 'extension', tools: [exec] })],
      systemPrompt: { tokens: 100, stage: 'base' },
    });
    const declaration = { name: 'exec', description: 'discover()', parameters };
    expect(result.requestTokens).toBe(100 + JSON.stringify(declaration).length);
  });

  it('omits the system prompt when the host has none to report', () => {
    expect(project().systemPrompt).toBeUndefined();
    expect(project().requestTokens).toBeUndefined();
  });
});
