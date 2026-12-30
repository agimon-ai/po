import type {
  PoHeadlessCapability,
  PoHeadlessLifecycleSnapshot,
  PoHeadlessPromptSnapshot,
} from '@agimon-ai/po-core/headless';
import { describe, expect, it } from 'vitest';

import { brainSkillsGraph } from '../../../src/services/brain';
import { helpLatentOffers } from '../../../src/services/latentCatalog';
import {
  BRAIN_EVENT_DESCRIPTIONS,
  BRAIN_GRAPH_KINDS,
  BRAIN_LINK_KINDS,
  brainEdgeWeight,
  brainRelated,
  collapseToPlugins,
  latentGraph,
  lifecycleGraph,
  peersGraph,
  promptGraph,
  resolveBrainId,
  skillsGraph,
  suggestBrainIds,
  unifiedGraph,
  type BrainGraph,
  type BrainUnifiedParts,
} from '../../../src/types/brainGraph';

const stats = { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null };
const hook = (event: string, source: string, order: number, name: string) => ({
  event,
  source,
  order,
  name,
  description: `${name} hook.`,
  stats,
});
const skill = (source: string, name: string, extra: Partial<PoHeadlessCapability> = {}): PoHeadlessCapability => ({
  source,
  name,
  kind: 'skill',
  active: true,
  discoverable: true,
  ...extra,
});
const tool = (source: string, name: string): PoHeadlessCapability => ({
  source,
  name,
  kind: 'tool',
  active: true,
  discoverable: true,
});
const contribution = (
  id: string,
  section: string,
  kind: 'core' | 'resource' | 'tool' | 'hook',
  sources: string[],
  name: string | null,
) => ({
  id,
  section,
  owner: { kind, sources, name },
  operation: 'append' as const,
  attribution: 'exact' as const,
  span: null,
  tokens: 5,
});

const capabilities: PoHeadlessCapability[] = [
  skill('@a/browse', 'codemode-how-to-browse', {
    relations: [{ kind: 'references', skill: 'codemode-how-to-lint', evidence: 'link' }],
  }),
  skill('@a/old-lint', 'codemode-how-to-lint', { active: false, relations: [] }),
  skill('@a/lint', 'codemode-how-to-lint', { relations: [] }),
  tool('@a/read', 'read'),
  tool('@a/ghost', 'ghost'),
];
const namespaces = [
  { name: 'browser', source: '@a/browse', summary: 'Browse pages.', guide: 'codemode-how-to-browse' },
  { name: 'lint', source: '@a/lint', summary: 'Lint files.', guide: 'codemode-how-to-lint' },
];
const lifecycle = {
  ready: true,
  hooks: [hook('operation_before', '@a/browse', 0, 'browse-guard')],
} as unknown as PoHeadlessLifecycleSnapshot;
const prompt: PoHeadlessPromptSnapshot = {
  revision: 1,
  stage: 'effective',
  estimator: 'test',
  totalTokens: 40,
  sections: [
    'po',
    'po-tools',
    'po-hooks',
    'po-skill-codemode-how-to-lint',
    'po-skill-codemode-how-to-browse',
    'po-context-po_2f_profile-config',
  ].map((key) => ({ key, placement: 'committed' as const, fingerprint: key, tokens: 5, changed: false })),
  removed: [],
  contributions: [
    contribution('c0', 'po', 'core', [], null),
    contribution('c1', 'po-tools', 'tool', ['@a/read', '@a/other'], 'read'),
    contribution('c2', 'po-skill-codemode-how-to-lint', 'resource', ['@a/lint'], 'codemode-how-to-lint'),
    contribution('c3', 'po-hooks', 'hook', ['@a/browse'], 'browse-guard'),
    contribution('c4', 'po-hooks', 'resource', ['@a/lint'], 'missing-skill'),
    contribution('c5', 'po-skill-codemode-how-to-browse', 'core', [], null),
    contribution('c6', 'po-context-po_2f_profile-config', 'resource', ['@a/lint'], 'po/profile-config'),
  ],
};
const node = (id: string, label: string, role: BrainGraph['nodes'][number]['role']) => ({
  id,
  label,
  role,
  detail: `${label}.`,
});
const web: BrainGraph = {
  nodes: [
    node('plugin:@a/browse', '@a/browse', 'plugin'),
    node('slot:activity.browser', 'activity.browser', 'slot'),
    node('slot:page', 'page', 'slot'),
  ],
  links: [
    { source: 'plugin:@a/browse', target: 'slot:activity.browser', kinds: ['fills'] },
    { source: 'plugin:@a/browse', target: 'slot:page', kinds: ['fills'] },
  ],
};
const native: BrainGraph = {
  nodes: [node('plugin:@a/browse', '@a/browse', 'plugin'), node('slot:page', 'page', 'slot')],
  links: [{ source: 'plugin:@a/browse', target: 'slot:page', kinds: ['fills'] }],
};

function parts(): BrainUnifiedParts {
  return {
    layers: {
      backend: { nodes: [], links: [] },
      web,
      native,
      lifecycle: lifecycleGraph(lifecycle, []),
      prompt: promptGraph(prompt, []),
      skills: skillsGraph(capabilities, [], namespaces).graph,
    },
    capabilities,
    contributions: prompt.contributions,
  };
}
const skillId = (source: string, name: string) => `skill:${source}/${name}`;
const hookId = 'hook:operation_before/@a/browse/0';
const linkOf = (graph: BrainGraph, source: string, target: string) =>
  graph.links.find((link) => link.source === source && link.target === target);

describe('unifiedGraph', () => {
  it.each([
    ['memory', 'profile', 'codemode-how-to-memory'],
    ['brain', 'help', 'codemode-how-to-brain'],
    ['exec', 'codemode', 'how-to-codemode'],
  ])('connects %s to the available owner and exact guide, not an absent plugin', (name, pkg, guide) => {
    const source = `@agimon-ai/po-${pkg}`;
    const isTool = name === 'exec';
    const available = [skill(source, guide), ...(isTool ? [tool(source, name)] : [])];
    const input = parts();
    input.capabilities = available;
    input.layers.skills = skillsGraph(available, [], isTool ? [] : [{ name, source, guide, summary: name }]).graph;
    const graph = unifiedGraph(input);
    const start = `${isTool ? 'tool' : 'namespace'}:${name}`;
    const ids = brainRelated(graph, start, { depth: 2 }).related.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining([`plugin:${source}`, skillId(source, guide)]));
    const missing = skillsGraph([], [], [{ name, source, guide, summary: name }]);
    expect(missing.diagnostics).toContainEqual(expect.stringContaining(guide));
    expect(missing.graph.nodes.some(({ id }) => id === skillId(source, guide))).toBe(false);
  });

  it('maps Session MCP tools and guidance without merging local namesakes', () => {
    const input = parts();
    const source = '@a/read';
    const guide = 'codemode-how-to-lint';
    const remoteTool = `mcp-tool:${source}/read`;
    const remoteSkill = `mcp-skill:${source}/${guide}`;
    input.layers.skills = brainSkillsGraph(capabilities, [], namespaces, {
      inspectSessionMcp: () => ({
        revision: 42,
        capabilities: [
          { kind: 'tool', source, name: 'read', description: 'Remote read', active: true },
          { kind: 'skill', source, name: guide, description: 'Remote guide', active: false, guides: ['read'] },
        ],
      }),
    });
    const graph = unifiedGraph(input);
    expect(graph.nodes.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['tool:read', skillId('@a/lint', guide), remoteTool, remoteSkill]),
    );
    expect(linkOf(graph, `plugin:${source}`, remoteTool)?.kinds).toEqual(['provides']);
    expect(linkOf(graph, remoteTool, remoteSkill)?.kinds).toEqual(['guides']);
    expect(linkOf(graph, 'tool:read', remoteSkill)).toBeUndefined();
    expect(
      linkOf(graph, 'plugin:@agimon-ai/po-session-mcp', 'mcp-tool:@agimon-ai/po-session-mcp/session_capabilities')
        ?.kinds,
    ).toEqual(['provides']);
    const detail = (id: string) => graph.nodes.find((node) => node.id === id)?.detail;
    expect(detail(remoteTool)).toContain('Active in the catalog: yes. Revision: 42.');
    expect(detail(remoteTool)).toContain('Granted to this connection: unknown');
    expect(detail(remoteTool)).toContain('Unprefixed wire name: read.');
    expect(detail(remoteSkill)).toContain('Implemented: yes. Active in the catalog: no.');
  });

  it('links namespace:sessions to codemode-how-to-session with a guides link from namespace to skill', () => {
    const input = parts();
    const sessionSkill = {
      kind: 'skill' as const,
      source: '@agimon-ai/po-network',
      name: 'codemode-how-to-session',
      description: 'Session guide',
      active: true,
      discoverable: true,
    };
    const sessionNamespace = {
      name: 'sessions',
      source: '@agimon-ai/po-network',
      guide: 'codemode-how-to-session',
      summary:
        'List related sessions and start briefed work as a coordinator. Message them with network. Close an idle child you started when its work is finished. No delete.',
      declarations: 'declare const sessions: {};',
    };
    input.layers.skills = brainSkillsGraph([...capabilities, sessionSkill], [], [...namespaces, sessionNamespace], {});
    const graph = unifiedGraph(input);
    expect(graph.nodes.find((node) => node.id === 'namespace:sessions')).toBeDefined();
    expect(
      linkOf(graph, 'namespace:sessions', skillId('@agimon-ai/po-network', 'codemode-how-to-session'))?.kinds,
    ).toEqual(['guides']);
  });

  it('keeps the six base layers and leaves per-kind graphs untouched', () => {
    const input = parts();
    const before = structuredClone(input);
    unifiedGraph(input);
    unifiedGraph(input, { fold: true });
    expect(BRAIN_GRAPH_KINDS).toContain('peers');
    expect(input).toEqual(before);
  });

  it('merges by unique id, deterministically', () => {
    const graph = unifiedGraph(parts());
    expect(new Set(graph.nodes.map((entry) => entry.id)).size).toBe(graph.nodes.length);
    expect(unifiedGraph(parts())).toEqual(graph);
    expect(graph.nodes.find((entry) => entry.id === 'plugin:@a/browse')?.layers).toEqual([
      'web',
      'native',
      'lifecycle',
      'prompt',
      'skills',
    ]);
  });

  it('carries web and native layers and provenance on nodes and links', () => {
    const graph = unifiedGraph(parts());
    const webOnly = linkOf(graph, 'plugin:@a/browse', 'slot:activity.browser')!;
    expect(webOnly.layers).toEqual(['web']);
    expect(webOnly.provenance).toEqual(['mounted']);
    const shared = linkOf(graph, 'plugin:@a/browse', 'slot:page')!;
    expect(shared.layers).toEqual(['web', 'native']);
    expect(shared.provenance).toEqual(['mounted', 'installed']);
    const slot = graph.nodes.find((entry) => entry.id === 'slot:page')!;
    expect(slot.provenance).toEqual(['mounted', 'installed']);
  });

  it('adds direct tools with their owner, even an owner no layer has', () => {
    const graph = unifiedGraph(parts());
    expect(linkOf(graph, 'plugin:@a/read', 'tool:read')?.kinds).toEqual(['provides']);
    expect(graph.nodes.find((entry) => entry.id === 'tool:ghost')?.role).toBe('tool');
    expect(graph.nodes.find((entry) => entry.id === 'plugin:@a/ghost')?.detail).toBe(
      'Provides direct tools. Origin: unknown.',
    );
    expect(linkOf(graph, 'plugin:@a/ghost', 'tool:ghost')?.kinds).toEqual(['provides']);
    expect(graph.diagnostics.some((entry) => entry.includes('which no layer has'))).toBe(false);
  });

  it('pins prompt sections to the skill, tool or hook that wrote them', () => {
    const graph = unifiedGraph(parts());
    expect(linkOf(graph, 'section:po-tools', 'tool:read')?.kinds).toEqual(['pins']);
    // Two owners of one tool text: one section node, one owner link each, one pin.
    expect(graph.nodes.filter((entry) => entry.id === 'section:po-tools')).toHaveLength(1);
    expect(graph.links.filter((link) => link.target === 'section:po-tools')).toHaveLength(2);
    expect(
      linkOf(graph, 'section:po-skill-codemode-how-to-lint', skillId('@a/lint', 'codemode-how-to-lint'))?.kinds,
    ).toEqual(['pins']);
    expect(linkOf(graph, 'section:po-hooks', hookId)?.kinds).toEqual(['pins']);
    expect(graph.links.some((link) => link.source === 'section:po' && link.kinds.includes('pins'))).toBe(false);
    expect(graph.diagnostics).toContain('Prompt section po-hooks: resource missing-skill has no node to pin.');
    // A context resource is not a skill: its owner link is the whole story.
    expect(linkOf(graph, 'plugin:@a/lint', 'section:po-context-po_2f_profile-config')?.evidence).toContain('adds ~5');
    expect(graph.diagnostics.some((entry) => entry.includes('po-context-'))).toBe(false);
    expect(
      linkOf(graph, 'section:po-skill-codemode-how-to-browse', skillId('@a/browse', 'codemode-how-to-browse'))?.kinds,
    ).toEqual(['pins']);
    expect(graph.diagnostics).toContain(
      'Prompt section po-skill-codemode-how-to-browse: pinned skill matched by name prefix, not by owner.',
    );
    const ids = new Set(graph.nodes.map((entry) => entry.id));
    expect(graph.links.every((link) => ids.has(link.source) && ids.has(link.target))).toBe(true);
  });

  it('links a skill that points at a guide to that namespace', () => {
    const graph = unifiedGraph(parts());
    expect(linkOf(graph, skillId('@a/browse', 'codemode-how-to-browse'), 'namespace:lint')?.evidence).toContain(
      'via guide',
    );
  });

  it('links a skill straight to each namespace it names with @codemode', () => {
    const linked = skill('@a/browse', 'codemode-how-to-browse', {
      codemodeLinks: [
        { namespace: 'lint', member: 'check', evidence: 'link' },
        { namespace: 'ghost', evidence: 'link' },
      ],
    });
    const { graph, diagnostics } = skillsGraph([linked, capabilities[2]!], [], namespaces);
    expect(linkOf(graph, skillId('@a/browse', 'codemode-how-to-browse'), 'namespace:lint')?.evidence).toContain(
      'codemode',
    );
    expect(diagnostics).toContain(
      'codemode-how-to-browse references namespace ghost, which this session does not have.',
    );
  });

  it('reports session layers out of scope when asked', () => {
    const graph = unifiedGraph({
      layers: { backend: { nodes: [], links: [] }, web, native },
      status: { lifecycle: 'not-in-scope', prompt: 'not-in-scope', skills: 'not-in-scope', peers: 'not-in-scope' },
    });
    expect(graph.layerStatus).toEqual({
      backend: 'included',
      web: 'included',
      native: 'included',
      lifecycle: 'not-in-scope',
      prompt: 'not-in-scope',
      skills: 'not-in-scope',
      peers: 'not-in-scope',
    });
  });

  it('folds hooks and pinned skill sections for display only', () => {
    const unfolded = unifiedGraph(parts());
    const folded = unifiedGraph(parts(), { fold: true });
    expect(unfolded.nodes.some((entry) => entry.id === hookId)).toBe(true);
    expect(unfolded.nodes.some((entry) => entry.id === 'section:po-skill-codemode-how-to-lint')).toBe(true);
    expect(folded.nodes.some((entry) => entry.role === 'hook')).toBe(false);
    expect(folded.nodes.some((entry) => entry.id.startsWith('section:po-skill-'))).toBe(false);
    expect(linkOf(folded, 'plugin:@a/browse', 'event:operation_before')?.kinds).toEqual(['handles']);
    expect(folded.nodes.find((entry) => entry.id === skillId('@a/lint', 'codemode-how-to-lint'))?.detail).toContain(
      'Pinned in the system prompt as section po-skill-codemode-how-to-lint.',
    );
    expect(folded.nodes.length).toBeLessThan(unfolded.nodes.length);
  });

  it('folds many hooks into one handles link per plugin and event', () => {
    const busy = lifecycleGraph(
      {
        ready: true,
        hooks: Array.from({ length: 500 }, (_, order) => hook('operation_before', '@a/busy', order, `h${order}`)),
      } as unknown as PoHeadlessLifecycleSnapshot,
      [],
    );
    expect(unifiedGraph({ layers: { lifecycle: busy } }).nodes.length).toBe(502);
    const start = performance.now();
    expect(unifiedGraph({ layers: { lifecycle: busy } }, { fold: true }).nodes.length).toBe(2);
    if (process.env.PO_BENCH) console.info('fold 500 hooks', performance.now() - start);
  });

  it('names a plugin origin once when several layers describe it', () => {
    const plugin = (detail: string): BrainGraph => ({
      nodes: [
        { id: 'plugin:@a/x', label: '@a/x', role: 'plugin' as const, detail },
        { id: 'slot:s', label: 's', role: 'slot' as const, detail: 'Slot.' },
      ],
      links: [{ source: 'plugin:@a/x', target: 'slot:s', kinds: ['fills'] }],
    });
    const graph = unifiedGraph({
      layers: {
        lifecycle: plugin('Plugin origin: po.'),
        prompt: plugin('Adds text to the system prompt. Origin: po.'),
        skills: plugin('Ships skills. Origin: po.'),
      },
    });
    expect(graph.nodes.find((entry) => entry.id === 'plugin:@a/x')?.detail).toBe(
      'Adds text to the system prompt.\nShips skills.\nOrigin: po.',
    );
  });
});

describe('resolveBrainId', () => {
  const graph = unifiedGraph(parts());
  it.each([
    ['browser.fill', ['namespace:browser'], 'fill'],
    ['operation:browser.fill', ['namespace:browser'], 'fill'],
    ['tool:browser.fill', ['namespace:browser'], 'fill'],
    [
      'skill:codemode-how-to-lint',
      [skillId('@a/lint', 'codemode-how-to-lint'), skillId('@a/old-lint', 'codemode-how-to-lint')],
      undefined,
    ],
    ['tool:read', ['tool:read'], undefined],
    ['@a/browse', ['plugin:@a/browse'], undefined],
    ['browse', ['plugin:@a/browse'], undefined],
    ['hook:browse-guard', [hookId], undefined],
  ])('resolves %s', (id, ids, member) => {
    const resolved = resolveBrainId(graph, id);
    expect(resolved.ids).toEqual(ids);
    expect(resolved.member).toBe(member);
  });

  it('falls back to ordinary lookup for a malformed legacy id', () => {
    const label = '[not JSON';
    const node = { id: 'hook:example', role: 'hook' as const, label, detail: '' };
    expect(resolveBrainId({ ...graph, nodes: [node] }, `hook:${label}`).ids).toEqual([node.id]);
    expect(resolveBrainId(graph, 'hook:[{"toString":0}]').ids).toEqual([]);
  });

  it('suggests ids on a miss', () => {
    expect(resolveBrainId(graph, 'skill:codemode-how-to-browsing').ids).toEqual([]);
    expect(suggestBrainIds(graph, 'brows')).toContain('plugin:@a/browse');
  });
});

describe('brainRelated', () => {
  it('scores a link by its strongest kind', () => {
    expect(brainEdgeWeight(['requires', 'references'])).toBe(5);
    expect(brainEdgeWeight(['consumes'])).toBe(1);
    expect(brainEdgeWeight(['owned-by'])).toBe(2);
  });

  it('walks both directions to owners, slots, hooks and other plugins', () => {
    const graph = unifiedGraph(parts());
    const walk = brainRelated(graph, 'namespace:browser', {
      conditions: [
        { source: '@a/browse', when: { domains: ['web'] } },
        { source: '@a/lint', when: { attribution: { kind: 'mode', name: 'help' } } },
      ],
    });
    const ids = walk.related.map((entry) => entry.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'plugin:@a/browse',
        skillId('@a/browse', 'codemode-how-to-browse'),
        'slot:activity.browser',
        hookId,
        'plugin:@a/lint',
      ]),
    );
    expect(walk.groupedByPlugin[0]?.plugin).toBe('plugin:@a/browse');
    expect(walk.clusters).toEqual(
      expect.arrayContaining([
        { id: 'domain:web', basis: 'domain', plugins: ['plugin:@a/browse'] },
        { id: 'mode:help', basis: 'mode', plugins: ['plugin:@a/lint'] },
        { id: 'relations:plugin:@a/browse', basis: 'relations', plugins: ['plugin:@a/browse', 'plugin:@a/lint'] },
      ]),
    );
    const scores = walk.related.map((entry) => entry.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it('skips a busy event and the plugins of its other hooks', () => {
    const hooks = [
      hook('operation_before', '@a/browse', 0, 'browse-guard'),
      ...Array.from({ length: 9 }, (_, order) => hook('operation_before', `@a/other${order}`, order + 1, `o${order}`)),
    ];
    const graph = unifiedGraph({
      layers: { lifecycle: lifecycleGraph({ ready: true, hooks } as unknown as PoHeadlessLifecycleSnapshot, []) },
    });
    const walk = brainRelated(graph, 'plugin:@a/browse');
    expect(walk.skippedHubs).toEqual(['event:operation_before']);
    expect(walk.groupedByPlugin.map((entry) => entry.plugin)).toEqual(['plugin:@a/browse']);
    expect(brainRelated(graph, 'plugin:@a/browse', { includeHubs: true }).skippedHubs).toEqual([]);
  });

  it('skips a prompt section several plugins write to', () => {
    const graph = unifiedGraph(parts());
    const walk = brainRelated(graph, 'tool:read');
    expect(walk.skippedHubs).toContain('section:po-tools');
    expect(walk.related.map((entry) => entry.id)).not.toContain('plugin:@a/other');
  });

  it('satisfies the Step 2 contract: role-qualified ids, closed link kinds, event descriptions, and 3-step plugin-creation walk', () => {
    const walkCapabilities: PoHeadlessCapability[] = [
      tool('@agimon-ai/po-help', 'help_status'),
      skill('@agimon-ai/po-help', 'help-how-to-create-plugin', {
        description: 'Create my own Po plugin without reading Po source.',
        relations: [
          { kind: 'requires', skill: 'codemode-how-to-scaffold', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-lint', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-extensions', evidence: 'declared' },
        ],
      }),
      skill('@agimon-ai/po-scaffold', 'codemode-how-to-scaffold', { description: 'Scaffold templates.' }),
      skill('@agimon-ai/po-lint', 'codemode-how-to-lint', { description: 'Lint code.' }),
      skill('@agimon-ai/po-preset', 'codemode-how-to-extensions', { description: 'Enable extensions.' }),
    ];
    const base = parts();
    const graph = unifiedGraph({
      ...base,
      capabilities: [...(base.capabilities ?? []), ...walkCapabilities],
      layers: {
        ...base.layers,
        skills: skillsGraph(
          walkCapabilities,
          [],
          [
            {
              name: 'scaffold',
              source: '@agimon-ai/po-scaffold',
              summary: 'Scaffold templates.',
              guide: 'codemode-how-to-scaffold',
            },
            {
              name: 'lint',
              source: '@agimon-ai/po-lint',
              summary: 'Lint code.',
              guide: 'codemode-how-to-lint',
            },
            {
              name: 'extensions',
              source: '@agimon-ai/po-preset',
              summary: 'Enable workspace layers.',
              guide: 'codemode-how-to-extensions',
            },
          ],
        ).graph,
      },
    });

    // Zero JSON ids and zero unknown link kinds.
    const allowedKinds = new Set<string>(BRAIN_LINK_KINDS);
    for (const node of graph.nodes) {
      expect(node.id).not.toMatch(/[[{]/u);
      expect(node.id).toContain(':');
    }
    for (const link of graph.links) {
      expect(link.kinds.length).toBeGreaterThan(0);
      for (const kind of link.kinds) expect(allowedKinds.has(kind)).toBe(true);
    }

    // Every lifecycle event has a non-generic description.
    for (const description of Object.values(BRAIN_EVENT_DESCRIPTIONS)) {
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description).not.toBe('Lifecycle event.');
    }

    // 3-step walk from help_status reaches the creation skill and scaffold, lint, extensions namespaces.
    const hop1 = brainRelated(graph, 'tool:help_status', { depth: 3 });
    const hop1Ids = new Set(hop1.related.map((entry) => entry.id));
    expect(hop1Ids.has('skill:@agimon-ai/po-help/help-how-to-create-plugin')).toBe(true);

    const hop2 = brainRelated(graph, 'skill:@agimon-ai/po-help/help-how-to-create-plugin', { depth: 2 });
    const hop2Ids = new Set(hop2.related.map((entry) => entry.id));
    expect(hop2Ids.has('namespace:scaffold')).toBe(true);
    expect(hop2Ids.has('namespace:lint')).toBe(true);
    expect(hop2Ids.has('namespace:extensions')).toBe(true);
  });

  it('bridges only exact-match capabilities applied in self, never remote or configured-only capabilities', () => {
    const base = parts();
    const peers = peersGraph(
      {
        peers: [
          {
            sessionId: 'self',
            name: 'Dev Po',
            self: true,
            trustedAssistant: true,
            profile: { id: 'dev-po', label: 'Dev Po' },
            capabilities: {
              configured: [
                { kind: 'tool', source: '@a/ghost', name: 'ghost' },
                { kind: 'skill', source: '@a/lint', name: 'codemode-how-to-lint' },
              ],
              applied: [
                { kind: 'tool', source: '@a/read', name: 'read' },
                { kind: 'skill', source: '@a/browse', name: 'codemode-how-to-browse' },
                // Same tool name, wrong source: must NOT bridge.
                { kind: 'tool', source: '@wrong/read', name: 'read' },
              ],
            },
          },
          {
            sessionId: 'remote-assistant',
            name: 'Atlas',
            trustedAssistant: true,
            capabilities: {
              configured: [],
              applied: [{ kind: 'tool', source: '@a/ghost', name: 'ghost' }],
            },
          },
        ],
      },
      true,
    );
    const graph = unifiedGraph({
      ...base,
      layers: { ...base.layers, peers },
    });

    const equivalents = graph.links.filter(
      (link) => link.kinds.includes('equivalent-of') && link.layers?.includes('peers'),
    );
    expect(equivalents.map((link) => `${link.source} -> ${link.target}`)).toEqual([
      'peer-capability:["skill","@a/browse","codemode-how-to-browse"] -> skill:@a/browse/codemode-how-to-browse',
      'peer-capability:["tool","@a/read","read"] -> tool:read',
    ]);
    // Remote peer's applied tool, configured-only capabilities, and wrong-source tool must stay unbridged.
    expect(equivalents.some((link) => link.target === 'tool:ghost')).toBe(false);
    expect(equivalents.some((link) => link.target === 'skill:@a/lint/codemode-how-to-lint')).toBe(false);
    expect(equivalents.some((link) => link.source.includes('@wrong/read'))).toBe(false);
    expect(graph.nodes.find((node) => node.id === 'peer:remote-assistant')?.trustedAssistant).toBe(true);
    expect(graph.nodes.find((node) => node.id === 'peer:self')?.self).toBe(true);
  });

  it('keeps peer, profile, and peer-capability nodes uncollapsed above the layout limit', () => {
    const peers = peersGraph(
      {
        peers: [
          {
            sessionId: 'self',
            name: 'Caller',
            self: true,
            profile: { id: 'p1', label: 'Caller Profile' },
            capabilities: { configured: [], applied: [{ kind: 'skill', source: 'pkg', name: 'deploy' }] },
          },
          {
            sessionId: 'assistant-1',
            name: 'Atlas',
            trustedAssistant: true,
            capabilities: { configured: [], applied: [] },
          },
        ],
      },
      true,
    );
    const collapsed = collapseToPlugins({
      nodes: [
        ...peers.nodes,
        { id: 'plugin:pkg', label: 'pkg', role: 'plugin', detail: '' },
        { id: 'service:s1', label: 's1', role: 'service', detail: '' },
      ],
      links: [...peers.links, { source: 'plugin:pkg', target: 'service:s1', kinds: ['provides'] }],
    });
    expect(collapsed.nodes.some((n) => n.id === 'peer:self')).toBe(true);
    expect(collapsed.nodes.some((n) => n.id === 'peer:assistant-1')).toBe(true);
    expect(collapsed.nodes.some((n) => n.id === 'profile:p1')).toBe(true);
    expect(collapsed.nodes.some((n) => n.role === 'peer-capability')).toBe(true);
    expect(collapsed.nodes.some((n) => n.id === 'service:s1')).toBe(false);
  });

  it('resolves friendly peer/profile/capability labels, reports ambiguity, and exposes kinds/direction/sessionId in 3-call discovery', () => {
    const peers = peersGraph(
      {
        peers: [
          { sessionId: 'self', name: 'Caller', self: true, capabilities: { configured: [], applied: [] } },
          {
            sessionId: 'assistant-live',
            name: 'DeployAssistant',
            trustedAssistant: true,
            profile: { id: 'prof-ops', label: 'Ops Profile' },
            capabilities: {
              configured: [{ kind: 'skill', source: 'ops', name: 'release' }],
              applied: [{ kind: 'skill', source: 'ops', name: 'deploy' }],
            },
          },
          {
            sessionId: 'assistant-dup-1',
            name: 'Helper',
            trustedAssistant: true,
            capabilities: { configured: [], applied: [] },
          },
          {
            sessionId: 'assistant-dup-2',
            name: 'Helper',
            trustedAssistant: true,
            capabilities: { configured: [], applied: [] },
          },
        ],
      },
      true,
    );
    const graph = unifiedGraph({ layers: { peers } });

    // Unique friendly labels resolve cleanly.
    expect(resolveBrainId(graph, 'DeployAssistant')).toEqual({
      ids: ['peer:assistant-live'],
      resolvedFrom: 'DeployAssistant',
    });
    expect(resolveBrainId(graph, 'Ops Profile')).toEqual({ ids: ['profile:prof-ops'], resolvedFrom: 'Ops Profile' });
    expect(resolveBrainId(graph, 'deploy')).toEqual({
      ids: ['peer-capability:["skill","ops","deploy"]'],
      resolvedFrom: 'deploy',
    });

    // Ambiguous friendly label returns all candidates instead of picking one.
    expect(resolveBrainId(graph, 'Helper')).toEqual({
      ids: ['peer:assistant-dup-1', 'peer:assistant-dup-2'],
      resolvedFrom: 'Helper',
    });

    // 3-call discovery matrix:
    // 1. Configured-only capability ('release') has configured-for link to profile, NO applied-in peer.
    const releaseId = resolveBrainId(graph, 'release').ids[0]!;
    const releaseWalk = brainRelated(graph, releaseId, { depth: 1 });
    expect(releaseWalk.related.some((entry) => entry.kinds?.includes('applied-in'))).toBe(false);
    expect(releaseWalk.related).toEqual([
      expect.objectContaining({
        id: 'profile:prof-ops',
        role: 'profile',
        kinds: ['configured-for'],
        direction: 'out',
      }),
    ]);

    // 2. Reachable peer with applied-in capability ('deploy') exposes sessionId, trustedAssistant, kinds, direction directly.
    const deployId = resolveBrainId(graph, 'deploy').ids[0]!;
    const deployWalk = brainRelated(graph, deployId, { depth: 1 });
    expect(deployWalk.related).toEqual([
      expect.objectContaining({
        id: 'peer:assistant-live',
        role: 'peer',
        sessionId: 'assistant-live',
        trustedAssistant: true,
        kinds: ['applied-in'],
        direction: 'out',
      }),
    ]);

    // 3. Unreachable peer absent from caller-bound snapshot never appears in graph or related.
    expect(resolveBrainId(graph, 'UnreachableAssistant').ids).toEqual([]);
  });

  it('TP1: walks actual returned brainRelated paths from namespace:network across full, minimal, and Help-off selections with zero missing-target diagnostics', () => {
    const buildSelection = (opts: { optionalLayers: boolean; helpActive: boolean }) => {
      const skills = [
        skill('@agimon-ai/po-network', 'codemode-how-to-network', {
          relations: [{ kind: 'references', skill: 'codemode-how-to-session', evidence: 'link' }],
        }),
        skill('@agimon-ai/po-network', 'codemode-how-to-session', {
          relations: [{ kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' }],
        }),
        skill('@agimon-ai/po-help', 'codemode-how-to-brain', {
          relations: [
            { kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' },
            { kind: 'references', skill: 'codemode-how-to-session', evidence: 'link' },
          ],
        }),
        // Production lists Help-gated skills with Help off too: inactive, gated by the help mode condition.
        skill('@agimon-ai/po-profile', 'help-how-to-profile', {
          relations: [{ kind: 'references', skill: 'codemode-how-to-brain', evidence: 'link' }],
          when: { state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } },
          ...(opts.helpActive ? {} : { active: false, reason: 'inactive' as const }),
        }),
        ...(opts.optionalLayers
          ? [
              skill('@agimon-ai/po-team', 'codemode-how-to-team', {
                relations: [
                  { kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' },
                  { kind: 'references', skill: 'codemode-how-to-session', evidence: 'link' },
                ],
              }),
              skill('@agimon-ai/po-git', 'codemode-how-to-git', {
                relations: [
                  { kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' },
                  { kind: 'references', skill: 'codemode-how-to-session', evidence: 'link' },
                ],
              }),
              skill('@agimon-ai/po-calendar', 'codemode-how-to-calendar', {
                relations: [
                  { kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' },
                  { kind: 'references', skill: 'codemode-how-to-session', evidence: 'link' },
                ],
              }),
              skill('@agimon-ai/po-wake', 'codemode-how-to-wake', {
                relations: [{ kind: 'references', skill: 'codemode-how-to-network', evidence: 'link' }],
              }),
            ]
          : []),
      ];
      const skillLayer = skillsGraph(
        skills,
        [],
        [
          {
            name: 'network',
            source: '@agimon-ai/po-network',
            summary: 'Message sessions.',
            guide: 'codemode-how-to-network',
          },
          {
            name: 'sessions',
            source: '@agimon-ai/po-network',
            summary: 'Start sessions.',
            guide: 'codemode-how-to-session',
          },
        ],
      );
      expect(skillLayer.diagnostics).toEqual([]);
      // Help off: Brain still sees the latent selfImprove namespace and how to turn Help on.
      const latent = latentGraph([
        {
          id: 'mode:help',
          kind: 'mode',
          label: 'Help',
          description: 'Help mode.',
          source: '@agimon-ai/po-mode',
          active: opts.helpActive,
          approvable: true,
          requestVia: 'modes.enable',
        },
        ...helpLatentOffers(opts.helpActive),
      ]);
      const graph = unifiedGraph({ layers: { skills: skillLayer.graph }, latent });
      const walked = brainRelated(graph, 'namespace:network', { depth: 2 });
      return Object.assign(new Set(walked.related.map((entry) => entry.id)), { graph });
    };

    const full = buildSelection({ optionalLayers: true, helpActive: true });
    for (const id of [
      'skill:@agimon-ai/po-network/codemode-how-to-network',
      'skill:@agimon-ai/po-network/codemode-how-to-session',
      'skill:@agimon-ai/po-help/codemode-how-to-brain',
      'skill:@agimon-ai/po-team/codemode-how-to-team',
      'skill:@agimon-ai/po-git/codemode-how-to-git',
      'skill:@agimon-ai/po-calendar/codemode-how-to-calendar',
      'skill:@agimon-ai/po-wake/codemode-how-to-wake',
    ]) {
      expect(full.has(id)).toBe(true);
    }

    const minimal = buildSelection({ optionalLayers: false, helpActive: false });
    expect(minimal.has('skill:@agimon-ai/po-network/codemode-how-to-network')).toBe(true);
    expect(minimal.has('skill:@agimon-ai/po-network/codemode-how-to-session')).toBe(true);
    expect(minimal.has('skill:@agimon-ai/po-help/codemode-how-to-brain')).toBe(true);
    expect(minimal.has('skill:@agimon-ai/po-team/codemode-how-to-team')).toBe(false);

    const helpOff = buildSelection({ optionalLayers: true, helpActive: false });
    expect(helpOff.has('skill:@agimon-ai/po-team/codemode-how-to-team')).toBe(true);
    // Reachable but marked inactive, as production reports it.
    expect(helpOff.has('skill:@agimon-ai/po-profile/help-how-to-profile')).toBe(true);
    expect(
      helpOff.graph.nodes.find((node) => node.id === 'skill:@agimon-ai/po-profile/help-how-to-profile')?.detail,
    ).toContain('Not active: inactive.');
    const toHelp = brainRelated(helpOff.graph, resolveBrainId(helpOff.graph, 'selfImprove').ids[0]!, { depth: 3 });
    expect(toHelp.related.find((node) => node.id === 'namespace:modes')?.path).toEqual([
      'namespace:selfImprove',
      'mode:help',
      'namespace:modes',
    ]);
    expect(helpOff.graph.nodes.find((node) => node.id === 'mode:help')).toMatchObject({
      active: false,
      approvable: true,
      requestVia: 'modes.enable',
    });
  });

  it('TP2: exact (kind, source, name) tuple disambiguates duplicate capability names and excludes self-only peers', () => {
    const peers = peersGraph(
      {
        peers: [
          {
            sessionId: 'self',
            name: 'Caller',
            self: true,
            trustedAssistant: true,
            capabilities: {
              configured: [],
              applied: [{ kind: 'skill', source: 'pkg-self', name: 'deploy' }],
            },
          },
          {
            sessionId: 'assistant-a',
            name: 'Assistant A',
            trustedAssistant: true,
            capabilities: {
              configured: [],
              applied: [{ kind: 'skill', source: 'pkg-a', name: 'deploy' }],
            },
          },
          {
            sessionId: 'assistant-b',
            name: 'Assistant B',
            trustedAssistant: true,
            capabilities: {
              configured: [],
              applied: [{ kind: 'skill', source: 'pkg-b', name: 'deploy' }],
            },
          },
        ],
      },
      true,
    );
    const graph = unifiedGraph({ layers: { peers } });
    // Bare name is ambiguous across multiple sources: never guesses one.
    expect(resolveBrainId(graph, 'deploy').ids.length).toBeGreaterThanOrEqual(2);
    // Exact tuple resolves uniquely to pkg-b's assistant-b (non-self).
    const exactId = `peer-capability:${JSON.stringify(['skill', 'pkg-b', 'deploy'])}`;
    const walk = brainRelated(graph, exactId, { depth: 1 });
    expect(walk.related.filter((entry) => entry.kinds?.includes('applied-in') && entry.sessionId !== 'self')).toEqual([
      expect.objectContaining({ id: 'peer:assistant-b', sessionId: 'assistant-b' }),
    ]);
    // Self-only capability has no non-self applied-in peer.
    const selfOnlyId = `peer-capability:${JSON.stringify(['skill', 'pkg-self', 'deploy'])}`;
    const selfWalk = brainRelated(graph, selfOnlyId, { depth: 1 });
    expect(
      selfWalk.related.filter((entry) => entry.kinds?.includes('applied-in') && entry.sessionId !== 'self'),
    ).toEqual([]);
  });
});
