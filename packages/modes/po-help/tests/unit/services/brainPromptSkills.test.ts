import { PO_CODEMODE_CONTRACT, type PoCodemodeEntry, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessCapability,
  PoHeadlessCapabilitySnapshot,
  PoHeadlessPromptSnapshot,
} from '@agimon-ai/po-core/headless';
import { PO_ISOLATE_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import type { BrainServicesSnapshot } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import {
  brainPrompt,
  brainPromptText,
  brainSkills,
  createBrain,
  createBrainNamespace,
  visibleCodemodeEntries,
} from '../../../src/services/brain';
import type { BrainSessionReads } from '../../../src/services/brain/type';
import { brainApiForScope, createBrainApi, type BrainApiMount } from '../../../src/services/brainApi';
import { promptGraph, skillsGraph } from '../../../src/types/brainGraph';

const session = { id: 's', level: 'session' as const };
const services = (): BrainServicesSnapshot => ({
  scope: session,
  scopes: [session],
  packages: [{ scope: session, owner: { kind: 'package', packageName: '@me/mine', origin: 'personal' }, web: null }],
  services: [],
  consumers: [],
  edges: [],
  diagnostics: [],
});

const prompt: PoHeadlessPromptSnapshot = {
  revision: 3,
  stage: 'effective',
  estimator: 'gpt-tokenizer',
  totalTokens: 30,
  sections: [
    { key: 'po', placement: 'committed', fingerprint: 'a', tokens: 10, changed: false },
    { key: 'po-tools', placement: 'committed', fingerprint: 'b', tokens: 12, changed: true },
    { key: 'po-mode-plan', placement: 'request-tail', fingerprint: 'c', tokens: 8, changed: false },
  ],
  removed: ['po-context-old'],
  contributions: [
    {
      id: 'c1',
      section: 'po',
      owner: { kind: 'core', sources: [], name: null },
      operation: 'base',
      attribution: 'unavailable',
      span: null,
      tokens: 10,
    },
    {
      id: 'c2',
      section: 'po-tools',
      owner: {
        kind: 'tool',
        sources: ['@a/one', '@me/mine'],
        name: 'exec',
        contributors: [
          { source: '@a/one', name: 'files.read' },
          { source: '@me/mine', name: 'files.grep' },
        ],
      },
      operation: 'base',
      attribution: 'shared',
      span: { start: 0, end: 4 },
      tokens: 5,
    },
    {
      id: 'c3',
      section: 'po-tools',
      owner: { kind: 'tool', sources: ['@a/one'], name: 'edit' },
      operation: 'base',
      attribution: 'exact',
      span: { start: 5, end: 9 },
      tokens: 7,
    },
    {
      id: 'c4',
      section: 'po-mode-plan',
      owner: { kind: 'hook', sources: ['@a/plan'], name: 'mode' },
      operation: 'append',
      attribution: 'exact',
      span: { start: 0, end: 8 },
      tokens: 8,
    },
    {
      id: 'stale',
      section: 'po-context-old',
      owner: { kind: 'resource', sources: ['@a/one'], name: 'old' },
      operation: 'base',
      attribution: 'exact',
      span: null,
      tokens: 99,
    },
  ],
};

const skill = (name: string, source: string, extra: Partial<PoHeadlessCapability> = {}): PoHeadlessCapability => ({
  name,
  source,
  kind: 'skill',
  active: true,
  discoverable: true,
  ...extra,
});
const capabilities: PoHeadlessCapabilitySnapshot = {
  revision: 7,
  ready: true,
  capabilities: [
    skill('guide', '@a/one', {
      relations: [
        { kind: 'requires', skill: 'base', evidence: 'declared' },
        { kind: 'references', skill: 'missing', evidence: 'link' },
        { kind: 'references', skill: 'guide', evidence: 'link' },
      ],
    }),
    skill('base', '@me/mine', { relations: [] }),
    skill('base', '@a/one', { active: false, reason: 'shadowed', relations: [] }),
    skill('loner', '@a/one'),
    { ...skill('read', '@a/one'), kind: 'tool' },
  ],
};

const run = (sessionId = 's'): PoCodemodeRun => ({ sessionId, signal: new AbortController().signal, onDispose() {} });

describe('prompt graph and evidence', () => {
  it('links owners to sections in send order, keeps shared text apart and skips unknown sections', () => {
    const graph = promptGraph(prompt, services().packages);
    expect(graph.nodes.map(({ id }) => id)).toEqual([
      'plugin:@a/one',
      'plugin:@a/plan',
      'plugin:@me/mine',
      'plugin:po',
      'section:po',
      'section:po-mode-plan',
      'section:po-tools',
    ]);
    expect(graph.nodes.find(({ id }) => id === 'plugin:@me/mine')?.origin).toBe('personal');
    expect(
      graph.links.find(({ source, target }) => source === 'plugin:@a/one' && target === 'section:po-tools'),
    ).toMatchObject({ kinds: ['provides'], evidence: ['adds ~7', 'shares ~5'] });
    expect(graph.links.find(({ source }) => source === 'plugin:@me/mine')?.evidence).toContain('shares ~5');
    // Text a later rewrite took is the owner's claim, never counted as text it adds.
    expect(graph.links.find(({ source }) => source === 'plugin:po')?.evidence).toContain('rewritten ~10');
    expect(graph.nodes.find(({ id }) => id === 'section:po-mode-plan')?.detail).toContain('Request tail');
    expect(graph.nodes.find(({ id }) => id === 'section:po-tools')?.detail).toContain('Changed since');
    expect(JSON.stringify(graph)).not.toContain('po-context-old');
    expect(promptGraph(undefined, [])).toEqual({ nodes: [], links: [] });
  });

  it('explains missing, base and rewritten prompts without text', () => {
    expect(brainPrompt(undefined, false).diagnostics).toEqual([expect.stringContaining('cannot inspect')]);
    expect(brainPrompt(undefined, true)).toMatchObject({ snapshot: null });
    const base = brainPrompt({ ...prompt, stage: 'base' }, true);
    expect(base.diagnostics.join(' ')).toMatch(/Stage base.*1 contribution lost.*po-context-old/);
    expect(base.snapshot).not.toBe(prompt);
  });

  it('reads text only for the live revision and a known id', () => {
    const readPromptText = vi.fn(() => 'text');
    const reads: BrainSessionReads = { inspectPrompt: () => prompt, readPromptText };
    expect(brainPromptText(reads, { revision: 3, contribution: 'c3' })).toMatchObject({
      section: 'po-tools',
      contribution: { id: 'c3' },
      text: 'text',
    });
    expect(brainPromptText(reads, { revision: 3, section: 'po' })).toMatchObject({ section: 'po', contribution: null });
    expect(() => brainPromptText(reads, { revision: 2, section: 'po' })).toThrow('no longer current');
    expect(() => brainPromptText(reads, { revision: 3, contribution: 'nope' })).toThrow('Unknown contribution');
    expect(() => brainPromptText(reads, { revision: 3, section: 'nope' })).toThrow('Unknown section');
    expect(() => brainPromptText({}, { revision: 3, section: 'po' })).toThrow('cannot read');
    readPromptText.mockReturnValueOnce(undefined as never);
    expect(() => brainPromptText(reads, { revision: 3, section: 'po' })).toThrow('no longer current');
  });
});

describe('skills graph and evidence', () => {
  it('keeps shadowed copies apart, resolves to the used copy and reports missing targets', () => {
    const { graph, diagnostics } = skillsGraph(capabilities.capabilities, services().packages);
    const guide = 'skill:@a/one/guide';
    expect(graph.links).toContainEqual({
      source: guide,
      target: 'skill:@me/mine/base',
      kinds: ['requires'],
      evidence: ['declared'],
    });
    expect(graph.links.some(({ source, target }) => source === guide && target === guide)).toBe(false);
    expect(graph.nodes.find(({ id }) => id === 'skill:@a/one/base')?.detail).toContain('shadowed');
    expect(graph.nodes.find(({ id }) => id === 'skill:@a/one/loner')?.detail).toContain('Relations unknown');
    expect(graph.nodes.some(({ label }) => label === 'read')).toBe(false);
    expect(diagnostics).toEqual(['guide references missing, which this session does not have.']);
  });

  it('merges every relation between one pair and reports names offered twice', () => {
    const { graph, diagnostics } = skillsGraph(
      [
        skill('guide', '@a/one', {
          relations: [
            { kind: 'requires', skill: 'base', evidence: 'declared' },
            { kind: 'references', skill: 'base', evidence: 'link' },
            { kind: 'requires', skill: 'base', evidence: 'declared' },
          ],
        }),
        skill('base', '@a/one', { relations: [] }),
        skill('base', '@b/two', { relations: [] }),
        // Listed last but gated off, as live catalogs do: never counted, never the target.
        skill('base', '@c/three', { active: false, reason: 'inactive', relations: [] }),
      ],
      [],
    );
    expect(graph.links.filter(({ source }) => source === 'skill:@a/one/guide')).toEqual([
      {
        source: 'skill:@a/one/guide',
        target: 'skill:@b/two/base',
        kinds: ['requires', 'references'],
        evidence: ['declared', 'link'],
      },
    ]);
    expect(diagnostics).toEqual(['2 active skills are named base; relations point at the one from @b/two.']);
  });

  it('links code-mode namespaces to their owner and guide, and reports a guide the session lacks', () => {
    const { graph, diagnostics } = skillsGraph(capabilities.capabilities, services().packages, [
      { name: 'tasks', source: '@me/mine', summary: 'Track work.', guide: 'base' },
      { name: 'web', source: '@a/one', summary: 'Search.', guide: 'codemode-how-to-web' },
    ]);
    expect(graph.links).toContainEqual({ source: 'plugin:@me/mine', target: 'namespace:tasks', kinds: ['provides'] });
    expect(graph.links).toContainEqual({
      source: 'namespace:tasks',
      target: 'skill:@me/mine/base',
      kinds: ['guides'],
    });
    expect(graph.links.some(({ source }) => source === 'namespace:web')).toBe(false);
    expect(diagnostics).toContain('Namespace web names guide codemode-how-to-web, which this session does not have.');
  });
  it('lists back references, filters by name and reports gaps', () => {
    const all = brainSkills(capabilities);
    expect(all.skills.find(({ name, source }) => name === 'base' && source === '@me/mine')?.referencedBy).toEqual([
      { name: 'guide', source: '@a/one', kind: 'requires' },
    ]);
    // The shadowed copy is never what a relation by that name reaches.
    expect(all.skills.find(({ name, source }) => name === 'base' && source === '@a/one')?.referencedBy).toEqual([]);
    // guide references itself; the graph drops that link, and so does the summary.
    expect(all.skills.find(({ name }) => name === 'guide')?.referencedBy).toEqual([]);
    expect(all.diagnostics).toContain('1 skill has relations unknown: not read and none declared.');
    const gated = brainSkills({
      revision: 1,
      ready: true,
      capabilities: [
        skill('guide', '@a/one', {
          when: { domain: 'docs' },
          relations: [
            { kind: 'requires', skill: 'base', evidence: 'frontmatter' },
            { kind: 'references', skill: 'base', evidence: 'link' },
            { kind: 'references', skill: 'base', evidence: 'declared' },
          ],
          diagnostics: ['Unresolved skill link: ../x/SKILL.md'],
        }),
        skill('base', '@a/one', { relations: [] }),
      ],
    });
    expect(gated.skills[0]!.when).toEqual({ domain: 'docs' });
    // One back reference per kind, however many sources found it.
    expect(gated.skills[1]!.referencedBy).toEqual([
      { name: 'guide', source: '@a/one', kind: 'requires' },
      { name: 'guide', source: '@a/one', kind: 'references' },
    ]);
    expect(gated.diagnostics).toContain('guide (@a/one): Unresolved skill link: ../x/SKILL.md');
    expect(brainSkills(capabilities, 'absent').diagnostics).toContain('No skill named absent in this session.');
    expect(brainSkills(undefined)).toMatchObject({ ready: false, revision: null });
    expect(brainSkills({ ...capabilities, ready: false })).toMatchObject({ ready: false, revision: 7, skills: [] });
  });
});

describe('skill coalescing and conditional links', () => {
  it('coalesces one owner registering a name under several conditions into one row with whenAny', () => {
    const result = brainSkills({
      revision: 2,
      ready: true,
      capabilities: [
        skill('domain-guide', '@a/one', { active: false, when: { domain: 'docs' }, relations: [] }),
        skill('domain-guide', '@a/one', { active: true, when: { domain: 'blog' }, relations: [] }),
        skill('domain-guide', '@b/two', { active: false, when: { domain: 'docs' }, relations: [] }),
        skill('linker', '@a/one', {
          relations: [{ kind: 'references', skill: 'domain-guide', evidence: 'declared' }],
        }),
      ],
    });
    const rows = result.skills.filter(({ name }) => name === 'domain-guide');
    // Cross-owner shadowing stays apart; the duplicate rows from one owner become one.
    expect(rows.map(({ source }) => source)).toEqual(['@a/one', '@b/two']);
    expect(rows[0]).toMatchObject({
      active: true,
      when: { domain: 'blog' },
      whenAny: [{ domain: 'docs' }, { domain: 'blog' }],
      referencedBy: [{ name: 'linker', source: '@a/one', kind: 'references' }],
    });
    expect(rows[1]).not.toHaveProperty('whenAny');
    expect(rows[1]!.referencedBy).toEqual([]);
  });

  it('keeps conditional targets quiet but still reports real typos', () => {
    const { diagnostics } = skillsGraph(
      [
        skill('wake', '@a/one', {
          relations: [
            { kind: 'references', skill: 'objectives', evidence: 'declared', conditional: true },
            { kind: 'references', skill: 'typo', evidence: 'declared' },
          ],
        }),
      ],
      [],
    );
    expect(diagnostics).toEqual(['wake references typo, which this session does not have.']);
  });

  it('passes visible code-mode namespaces to the HTTP skills read like brain.skills', async () => {
    const entry = { name: 'docs', source: '@me/mine', summary: 'Docs.', guide: 'missing-guide', portable: true };
    const reads: BrainSessionReads = {
      inspectCapabilities: () => capabilities,
      namespaces: () => [entry as unknown as PoCodemodeEntry],
    };
    const handler = createBrainApi(
      createBrain({ scope: { snapshot: services } }),
      undefined,
      undefined,
      () => reads,
    ).start({
      scope: 'session',
      onNotice() {},
    });
    const body = (await (await handler.fetch(new Request('http://host/skills/summary'))).json()) as {
      diagnostics: string[];
    };
    expect(body).toEqual(brainSkills(capabilities, undefined, [entry as unknown as PoCodemodeEntry]));
    expect(body.diagnostics).toContain('Namespace docs names guide missing-guide, which this session does not have.');
  });
});

describe('brain namespace session reads', () => {
  type Members = Record<string, (input?: unknown) => Promise<unknown>>;
  const bind = (session_?: BrainSessionReads) =>
    createBrainNamespace({
      sessionId: 's',
      service: createBrain({ scope: { snapshot: services } }),
      assertActive() {},
      ...(session_ ? { session: session_ } : {}),
    }).bind(run()) as Members;

  it('serves prompt, text, preview, skills and session graphs, validating input', async () => {
    const previewPrompt = vi.fn(() => ({
      revision: 3,
      totalTokens: 22,
      deltaTokens: -8,
      sections: [],
      firstChangedCommitted: null,
      tailOnly: true,
      rejected: [],
    }));
    const members = bind({
      inspectPrompt: () => prompt,
      readPromptText: ({ contribution }) => (contribution === 'c2' ? '- 🔎' : 'secret'),
      previewPrompt,
      inspectCapabilities: () => capabilities,
    });
    expect(await members.prompt!()).toMatchObject({ snapshot: { revision: 3 } });
    expect(await members.promptText!({ revision: 3, contribution: 'c2' })).toMatchObject({
      text: '- 🔎',
      contribution: { attribution: 'shared', owner: prompt.contributions[1]!.owner },
    });
    expect(await members.promptText!({ revision: 3, contribution: 'c4' })).toMatchObject({ text: 'secret' });
    await expect(members.promptText!({ revision: 3 })).rejects.toThrow('exactly one');
    await expect(members.promptText!({ revision: 'x', section: 'po' })).rejects.toThrow('revision');
    await expect(members.promptText!({ revision: 3, section: 4 })).rejects.toThrow('section key');
    await expect(members.promptText!({ revision: 3, contribution: 4 })).rejects.toThrow('contribution id');
    expect(
      await members.previewPrompt!({ revision: 3, changes: [{ contribution: 'c4', operation: 'exclude' }] }),
    ).toMatchObject({ tailOnly: true });
    expect(previewPrompt).toHaveBeenCalledWith({
      revision: 3,
      changes: [{ contribution: 'c4', operation: 'exclude' }],
    });
    for (const changes of [
      [],
      [{ operation: 'exclude' }],
      [{ contribution: 'c4', operation: 'drop' }],
      [{ contribution: 'c4', operation: 'replace' }],
    ])
      await expect(members.previewPrompt!({ revision: 3, changes })).rejects.toThrow();
    await expect(members.previewPrompt!({ revision: null, changes: [] })).rejects.toThrow('revision');
    previewPrompt.mockReturnValueOnce(undefined as never);
    await expect(
      members.previewPrompt!({ revision: 3, changes: [{ contribution: 'c4', operation: 'replace', text: 'x' }] }),
    ).rejects.toThrow('no longer current');
    expect(await members.skills!({ name: 'guide' })).toMatchObject({ skills: [{ name: 'guide' }] });
    await expect(members.skills!({ name: '' })).rejects.toThrow('skill name');
    expect(await members.graph!({ kind: 'prompt' })).toMatchObject({ kind: 'prompt' });
    expect(await members.graph!({ kind: 'skills' })).toMatchObject({ kind: 'skills' });
    expect(await members.node!({ id: 'section:po' })).toEqual([expect.objectContaining({ kind: 'prompt' })]);
  });

  it('reports hosts without session reads instead of inventing inventories', async () => {
    const members = bind();
    expect(await members.prompt!()).toMatchObject({ snapshot: null });
    await expect(members.previewPrompt!({ revision: 1, changes: [] })).rejects.toThrow('cannot preview');
    expect(await members.graph!({ kind: 'skills' })).toEqual({ kind: 'skills', nodes: [], links: [] });
  });
});

describe('brain HTTP session graphs', () => {
  it('serves session graphs only at session scope and only for GET', async () => {
    const graph = { revision: 3, ready: true, graph: { nodes: [], links: [] }, diagnostics: [] };
    const read = vi.fn(() => graph);
    const api = createBrainApi(createBrain({ scope: { snapshot: services } }), undefined, read);
    const handler = api.start({ scope: 'session', onNotice() {} });
    const response = await handler.fetch(new Request('http://host/prompt'));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(graph);
    expect(read).toHaveBeenCalledWith('prompt', expect.any(AbortSignal));
    expect((await handler.fetch(new Request('http://host/skills', { method: 'POST' }))).status).toBe(405);
    read.mockReturnValueOnce(undefined as never);
    expect((await handler.fetch(new Request('http://host/skills'))).status).toBe(404);
    const workspace = api.start({ scope: 'workspace', onNotice() {} });
    expect((await workspace.fetch(new Request('http://host/prompt'))).status).toBe(404);
  });

  it('reads the live session agent for prompt and skills graphs', async () => {
    const scope = await PoServerScope.open('session');
    try {
      const agent = {
        inspectPrompt: () => prompt,
        inspectCapabilities: () => capabilities,
        inspectLifecycle: () => undefined,
      };
      const api = brainApiForScope({
        scope: scope.service(),
        host: { context: { scope: 'session', onNotice() {} } },
        agent: agent as unknown as BrainApiMount['agent'],
      });
      const handler = api.start({ scope: 'session', onNotice() {} });
      expect(await (await handler.fetch(new Request('http://host/prompt'))).json()).toMatchObject({
        revision: 3,
        ready: true,
        graph: { nodes: expect.arrayContaining([expect.objectContaining({ id: 'section:po' })]) },
      });
      expect(await (await handler.fetch(new Request('http://host/skills'))).json()).toMatchObject({
        revision: 7,
        ready: true,
        graph: { nodes: expect.arrayContaining([expect.objectContaining({ label: 'guide' })]) },
      });
    } finally {
      await scope.dispose();
    }
  });

  it('adds code-mode namespaces only where scripts reach them, the same through HTTP and brain.graph', async () => {
    const entries = (): PoCodemodeEntry[] => [
      { source: '@me/mine', name: 'tasks', summary: 'Track work.', declarations: '', guide: 'base', portable: true },
      { source: '@a/one', name: 'browser', summary: 'Pages.', declarations: '', guide: 'gone', portable: false },
    ];
    const tools = [{ name: 'exec', description: '', parameters: {} }];
    const read = async (liveObjects: boolean | undefined, codemode: boolean, exec = true) => {
      const host = await PoServerScope.open('host');
      const scope = await PoServerScope.open('session', host);
      try {
        if (liveObjects !== undefined) await host.bind(PO_ISOLATE_CONTRACT, { liveObjects, run: vi.fn() } as never);
        if (codemode) await scope.bind(PO_CODEMODE_CONTRACT, { entries } as never);
        const agent = {
          inspectCapabilities: () => capabilities,
          toolSurface: { readSurface: () => ({ tools: exec ? tools : [] }) },
        };
        const api = brainApiForScope({
          scope: scope.service(),
          host: { context: { scope: 'session', onNotice() {} } },
          agent: agent as unknown as BrainApiMount['agent'],
        });
        return (await (
          await api.start({ scope: 'session', onNotice() {} }).fetch(new Request('http://host/skills'))
        ).json()) as { graph: { nodes: { id: string }[] }; diagnostics: string[] };
      } finally {
        await host.dispose();
      }
    };
    const ids = (result: { graph: { nodes: { id: string }[] } }) =>
      result.graph.nodes.map(({ id }) => id).filter((id) => id.startsWith('namespace:'));
    const plain = await read(undefined, false);
    for (const result of [await read(true, false), await read(undefined, true), await read(true, true, false)])
      expect(result).toEqual(plain);
    const portable = await read(false, true);
    expect(ids(portable)).toEqual(['namespace:tasks']);
    const live = await read(true, true);
    expect(ids(live)).toEqual(['namespace:browser', 'namespace:tasks']);
    expect(live.diagnostics).toContain('Namespace browser names guide gone, which this session does not have.');

    const members = createBrainNamespace({
      sessionId: 's',
      // The opened scope has no package metadata; match it so owner origins agree.
      service: createBrain({ scope: { snapshot: () => ({ ...services(), packages: [] }) } }),
      assertActive() {},
      session: { inspectCapabilities: () => capabilities },
      namespaces: () => visibleCodemodeEntries({ entries }, { liveObjects: true }, tools),
    }).bind(run()) as Record<string, (input?: unknown) => Promise<unknown>>;
    expect(await members.graph!({ kind: 'skills' })).toEqual({ kind: 'skills', ...live.graph });
    expect(((await members.skills!()) as { diagnostics: string[] }).diagnostics).toEqual(live.diagnostics);
  });
  it('serves the code-mode prompt, text, preview and skill reads with the same results and refusals', async () => {
    const readPromptText = vi.fn(() => 'secret');
    const previewPrompt = vi.fn(() => ({
      revision: 3,
      totalTokens: 22,
      deltaTokens: -8,
      sections: [],
      firstChangedCommitted: null,
      tailOnly: true,
      rejected: [],
    }));
    let reads: BrainSessionReads | undefined = {
      inspectPrompt: () => prompt,
      readPromptText,
      previewPrompt,
      inspectCapabilities: () => capabilities,
    };
    const api = createBrainApi(createBrain({ scope: { snapshot: services } }), undefined, undefined, () => reads);
    const handler = api.start({ scope: 'session', onNotice() {} });
    const get = (path: string) => handler.fetch(new Request(`http://host${path}`));
    const preview = (body: string, headers?: Record<string, string>) =>
      handler.fetch(new Request('http://host/prompt/preview', { method: 'POST', body, headers }));

    const summary = await get('/prompt/summary');
    expect(summary.headers.get('cache-control')).toBe('no-store');
    const namespace = createBrainNamespace({
      sessionId: 's',
      service: createBrain({ scope: { snapshot: services } }),
      assertActive() {},
      session: reads,
    }).bind(run()) as Record<string, () => Promise<unknown>>;
    expect(await summary.json()).toEqual(await namespace.prompt!());
    expect(await (await get('/skills/summary')).json()).toEqual(brainSkills(capabilities));
    const skillsByName = namespace.skills as (input: unknown) => Promise<unknown>;
    expect(await (await get('/skills/summary?name=guide')).json()).toEqual(await skillsByName({ name: 'guide' }));
    const blank = await get('/skills/summary?name=');
    expect([blank.status, await blank.text()]).toEqual([400, 'name must be a skill name.']);
    expect(readPromptText).not.toHaveBeenCalled();

    expect(await (await get('/prompt/text?revision=3&contribution=c3')).json()).toMatchObject({
      contribution: { id: 'c3' },
      text: 'secret',
    });
    expect(readPromptText).toHaveBeenCalledWith({ revision: 3, contribution: 'c3' });
    const both = await get('/prompt/text?revision=3&section=po&contribution=c3');
    expect([both.status, await both.text()]).toEqual([400, 'Pass exactly one of section or contribution.']);
    expect((await get('/prompt/text?revision=abc&section=po')).status).toBe(400);
    expect((await get('/prompt/text?revision=2&section=po')).status).toBe(409);

    const body = JSON.stringify({ revision: 3, changes: [{ contribution: 'c4', operation: 'exclude' }] });
    expect(await (await preview(body)).json()).toMatchObject({ tailOnly: true });
    expect(previewPrompt).toHaveBeenCalledWith({
      revision: 3,
      changes: [{ contribution: 'c4', operation: 'exclude' }],
    });
    expect((await get('/prompt/preview')).status).toBe(405);
    expect((await handler.fetch(new Request('http://host/prompt/summary', { method: 'POST' }))).status).toBe(405);
    expect((await preview('{')).status).toBe(400);
    expect((await preview(JSON.stringify({ revision: 3, changes: [] }))).status).toBe(400);
    expect((await preview(body, { 'content-length': '5000000' })).status).toBe(413);
    // Without content-length the body is counted as it arrives and never parsed.
    const chunk = new Uint8Array(1_000_000).fill(32);
    let sent = 0;
    const chunked = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const calls = previewPrompt.mock.calls.length;
    const tooLarge = await handler.fetch(
      new Request('http://host/prompt/preview', { method: 'POST', body: chunked, duplex: 'half' } as RequestInit),
    );
    expect(tooLarge.status).toBe(413);
    expect(sent).toBeLessThan(10);
    expect(previewPrompt.mock.calls.length).toBe(calls);
    previewPrompt.mockReturnValueOnce(undefined as never);
    expect((await preview(body)).status).toBe(409);
    // A host failure is not reworded as the caller's mistake.
    previewPrompt.mockImplementationOnce(() => {
      throw new Error('provider detail');
    });
    await expect(preview(body)).rejects.toThrow('provider detail');

    reads = { inspectPrompt: () => prompt };
    expect((await preview(body)).status).toBe(404);
    expect((await get('/prompt/text?revision=3&section=po')).status).toBe(404);
    reads = undefined;
    expect((await get('/prompt/summary')).status).toBe(404);
    const workspace = api.start({ scope: 'workspace', onNotice() {} });
    expect((await workspace.fetch(new Request('http://host/skills/summary'))).status).toBe(404);
  });
});
