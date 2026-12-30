import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessCapabilitySnapshot, PoHeadlessLifecycleSnapshot } from '@agimon-ai/po-core/headless';
import type { BrainServicesSnapshot, BrainSlotsSnapshot } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { brainOperations, createBrain, createBrainNamespace } from '../../../src/services/brain';
import type { BrainLifecycle, BrainOperationSources } from '../../../src/services/brain/type';
import { createBrainIndex } from '../../../src/services/workspaceEngine';
import {
  BRAIN_EVENT_DESCRIPTIONS,
  BRAIN_LINK_KINDS,
  brainEdgeWeight,
  lifecycleGraph,
  type BrainGraph,
  type BrainNode,
  type BrainNodeView,
} from '../../../src/types/brainGraph';

const global = { id: 'opaque-g', level: 'host' as const };
const workspace = { id: 'opaque-w', level: 'workspace' as const };
const session = { id: 'opaque-s', level: 'session' as const };
const owner = { kind: 'package' as const, packageName: 'example', origin: 'unknown' as const };
const metadata = {
  version: 1 as const,
  slots: [
    { name: 'a', scope: 'host' as const, kind: 'data' as const },
    { name: 'a', scope: 'workspace' as const, kind: 'data' as const, description: 'near' },
    { name: 'unrelated', scope: 'host' as const, kind: 'data' as const },
    { name: 'cycle', parent: 'cycle', scope: 'session' as const, kind: 'component' as const },
    { name: 'missing', parent: 'absent', scope: 'session' as const, kind: 'component' as const },
  ],
  fills: [
    { id: 'same', slot: 'a', scope: 'host' as const, placement: 'verified' as const },
    { id: 'same', slot: 'a', scope: 'session' as const, placement: 'unverified' as const },
    { id: 'same', slot: 'unrelated', scope: 'host' as const, placement: 'verified' as const },
  ],
  diagnostics: [],
};
function snapshot(): BrainServicesSnapshot {
  return {
    scope: session,
    scopes: [session, workspace, global],
    packages: [
      { scope: session, owner, web: metadata },
      { scope: workspace, owner, web: metadata },
      { scope: global, owner, web: metadata },
      { scope: workspace, owner: { ...owner, packageName: 'legacy' }, web: null },
    ],
    services: [],
    consumers: [],
    edges: [],
    diagnostics: [],
  };
}
const run = (signal = new AbortController().signal, sessionId = 'one'): PoCodemodeRun => ({
  sessionId,
  signal,
  onDispose() {},
});
type Members = { services(): Promise<BrainServicesSnapshot>; slots(): Promise<BrainSlotsSnapshot> };

describe('brain', () => {
  it('shares built-ins but not admitted mounts or cancellation across identical session IDs', () => {
    const index = createBrainIndex();
    const full = createBrain({ scope: { snapshot } }, index);
    const restricted = createBrain({ scope: { snapshot: () => ({ ...snapshot(), clientPackages: [] }) } }, index);
    const first = full.slots();
    expect(first.fills).toHaveLength(2);
    expect(() => full.slots(AbortSignal.abort())).toThrow();
    const second = restricted.slots();
    expect(second.fills).toEqual([]);
    expect(second.diagnostics).toEqual([]);
    expect(second.slots).toEqual(first.slots.filter((slot) => slot.owner.kind === 'host'));
    expect(second.slots[0]?.owner).not.toBe(first.slots[0]?.owner);
    expect(full.slots()).toEqual(first);
  });
  it('resolves a wide snapshot of slot ancestry without leaking between reads', () => {
    const source = snapshot();
    const slots = Array.from({ length: 1000 }, (_, i) => ({
      name: 'leaf' + i,
      parent: 'root',
      scope: 'session' as const,
      kind: 'data' as const,
    }));
    source.clientPackages = [
      {
        scope: session,
        owner,
        web: { ...metadata, slots: [...slots, { name: 'root', scope: 'session', kind: 'data' }] },
      },
    ];
    const brain = createBrain({ scope: { snapshot: () => source } });
    const start = performance.now();
    for (let i = 0; i < 10; i++) expect(brain.slots().diagnostics).toEqual([]);
    if (process.env.PO_BENCH) console.info('slot ancestry 10x1000', performance.now() - start);
    source.clientPackages = [];
    expect(brain.slots().slots.some((slot) => slot.name === 'root')).toBe(false);
  });
  it('merges by package slot and slot/id, consumes declared ancestry levels and diagnoses gaps', () => {
    const result = createBrain({ scope: { snapshot } }).slots();
    const owned = result.slots.filter((slot) => slot.owner.packageName === 'example');
    expect(owned).toHaveLength(4);
    expect(owned.find((slot) => slot.name === 'a')).toMatchObject({ scope: workspace, description: 'near', owner });
    expect(result.fills).toHaveLength(2);
    expect(result.fills.find((fill) => fill.slot === 'a')).toMatchObject({ scope: session, placement: 'unverified' });
    expect(result.diagnostics.join(' ')).toMatch(/metadata unavailable/);
    expect(result.diagnostics.join(' ')).toMatch(/parent cycle/);
    expect(result.diagnostics.join(' ')).toMatch(/missing parent/);
    expect(result.diagnostics.join(' ')).toMatch(/browser mount inventory unavailable/);
    expect(result.slots.some((slot) => slot.name === 'home')).toBe(true);
  });

  it('uses actual admitted browser mounts, including web-only personal packages, instead of server guesses', () => {
    const source = snapshot();
    source.clientPackages = [
      {
        scope: session,
        owner: { kind: 'package', packageName: '@example/web-only', origin: 'personal' },
        web: {
          version: 1,
          slots: [{ name: 'own.panel', scope: 'session', description: 'My panel.', kind: 'component' }],
          fills: [{ id: 'mine', slot: 'page', scope: 'session', placement: 'verified' }],
          diagnostics: [],
        },
      },
    ];
    const result = createBrain({ scope: { snapshot: () => source } }).slots();
    expect(result.slots.find((slot) => slot.name === 'own.panel')).toMatchObject({
      scope: session,
      owner: { origin: 'personal' },
    });
    expect(result.slots.some((slot) => slot.owner.packageName === 'example')).toBe(false);
    expect(result.fills).toEqual([
      { id: 'mine', slot: 'page', scope: session, placement: 'verified', owner: source.clientPackages[0]!.owner },
    ]);
    expect(result.diagnostics.join(' ')).not.toMatch(/Coverage gap/);
    source.clientPackages = [];
    expect(createBrain({ scope: { snapshot: () => source } }).slots().fills).toEqual([]);
  });

  it('returns detached descriptions without changing public flags or origins', () => {
    const source = snapshot();
    const service = createBrain({ scope: { snapshot: () => source } });
    const first = service.services();
    first.scope.id = 'changed';
    first.packages[0]!.owner.origin = 'po';
    const slots = service.slots();
    slots.scope.id = 'also changed';
    slots.slots[0]!.owner.kind = 'unknown';
    expect(service.services()).toEqual(source);
    expect(source.scope.id).toBe('opaque-s');
    expect(source.packages[0]!.owner.origin).toBe('unknown');
  });

  it('refuses a foreign session, Help off and retained calls after withdrawal or abort', async () => {
    let active = false;
    const namespace = createBrainNamespace({
      sessionId: 'one',
      service: createBrain({ scope: { snapshot } }),
      assertActive() {
        if (!active) throw new Error('Help inactive');
      },
    });
    expect(() => namespace.bind(run(undefined, 'two'))).toThrow('another session');
    const controller = new AbortController();
    const members = namespace.bind(run(controller.signal)) as Members;
    await expect(members.services()).rejects.toThrow('Help inactive');
    active = true;
    expect(await members.services()).toEqual(snapshot());
    active = false;
    await expect(members.slots()).rejects.toThrow('Help inactive');
    active = true;
    controller.abort();
    await expect(members.services()).rejects.toThrow();
    await expect(members.slots()).rejects.toThrow();
  });

  it('does not invent descendant mounts from a global-only package manifest', () => {
    const source = snapshot();
    source.packages = source.packages.filter((pkg) => pkg.scope.level === 'host');
    const result = createBrain({ scope: { snapshot: () => source } }).slots();
    expect(
      result.slots.filter((slot) => slot.owner.packageName === 'example').every((slot) => slot.scope.level === 'host'),
    ).toBe(true);
    expect(result.fills.every((fill) => fill.scope.level === 'host')).toBe(true);
    expect(result.slots.find((slot) => slot.name === 'a')?.description).toBeNull();
  });

  it('does not consume metadata declared below the current ancestry', () => {
    const source = snapshot();
    source.scope = global;
    source.scopes = [global];
    source.packages = source.packages.filter((pkg) => pkg.scope.level === 'host');
    const result = createBrain({ scope: { snapshot: () => source } }).slots();
    expect(result.slots.every((slot) => slot.scope.level === 'host')).toBe(true);
    expect(result.slots.some((slot) => slot.name === 'cycle')).toBe(false);
  });

  it('serves the essential graphs and node views the Brain page draws, validating input', async () => {
    const members = createBrainNamespace({
      sessionId: 'one',
      service: createBrain({ scope: { snapshot } }),
      assertActive() {},
    }).bind(run()) as Members & {
      graph(input?: unknown): Promise<{ kind: string; nodes: { id: string }[]; links: unknown[] }>;
      node(input?: unknown): Promise<{ kind: string; links: { node: { id: string } }[] }[]>;
    };
    const web = await members.graph({ kind: 'web' });
    const plugin = `plugin:${owner.packageName}`;
    expect(web.kind).toBe('web');
    expect(web.nodes.map((node) => node.id)).toContain(plugin);
    expect((await members.graph()).kind).toBe('backend');
    expect((await members.graph({ kind: 'native' })).nodes).toEqual([]);
    const views = await members.node({ id: plugin });
    expect(views.map((view) => view.kind)).toEqual(['web']);
    expect(views[0]!.links.map((link) => link.node.id)).toContain('slot:a');
    expect(await members.node({ id: 'plugin:absent' })).toEqual([]);
    await expect(members.graph({ kind: 'mobile' })).rejects.toThrow('kind must be');
    await expect(members.node({})).rejects.toThrow('id must be');
    await expect(members.graph('web')).rejects.toThrow('options object');
  });
});

describe('brain lifecycle', () => {
  function evidence(): PoHeadlessLifecycleSnapshot {
    const hook = {
      source: 'example',
      name: 'review',
      description: 'Review calls.',
      event: 'operation_before' as const,
      order: 0,
      when: { state: { help: 'on' } },
      stats: { calls: 3, errors: 1, totalDurationMs: 15, maxDurationMs: 9, lastDurationMs: 4 },
    };
    return {
      revision: 7,
      ready: true,
      hooks: [
        hook,
        { ...hook, order: 1 },
        { ...hook, source: 'other', order: 2 },
        { ...hook, event: 'session_ready', name: null, description: null },
      ],
      activities: [
        { source: 'example', name: 'watch', active: false },
        { source: 'other', name: 'watch', active: true },
      ],
    };
  }
  type LifecycleMembers = { lifecycle(input?: unknown): Promise<BrainLifecycle> };
  const namespace = (lifecycle?: () => PoHeadlessLifecycleSnapshot, assertActive = () => {}) =>
    createBrainNamespace({
      sessionId: 'one',
      service: createBrain({ scope: { snapshot } }),
      assertActive,
      ...(lifecycle ? { lifecycle } : {}),
    });

  it('exposes ordered detached evidence, preserves duplicate registrations and diagnoses gaps', async () => {
    const source = evidence();
    const api = namespace(() => source);
    expect(api.declarations).toContain('lifecycle(input?: { event?: string }): Promise<Lifecycle>');
    const members = api.bind(run()) as unknown as LifecycleMembers;
    const result = await members.lifecycle();
    expect(result).toMatchObject(source);
    expect(result.diagnostics.join(' ')).toMatch(
      /Coverage:.*Missing metadata:.*Duplicate hook name review on operation_before: 3 distinct registrations retained \(example, example, other\), not merged\..*Duplicate activity name watch/,
    );
    expect(result.diagnostics.filter((note) => note.startsWith('Duplicate hook name'))).toHaveLength(1);
    expect(result.hooks).toHaveLength(4);
    // Even nested measurements and conditions must not alias host-owned data.
    (result.hooks[0]!.stats as { calls: number }).calls = 999;
    result.hooks[0]!.when!.state = { help: 'off' };
    expect((await members.lifecycle()).hooks[0]).toEqual(source.hooks[0]);
    const filtered = await members.lifecycle({ event: 'operation_before' });
    expect(filtered.hooks.map((hook) => hook.order)).toEqual([0, 1, 2]);
    expect(filtered.activities).toEqual(source.activities);
    expect((await members.lifecycle({ event: 'not_registered' })).diagnostics.join(' ')).toMatch(
      /Unknown event not_registered/,
    );
  });

  it('flags duplicate hook names by (event, name) across owners without flagging same-name reuse across events', async () => {
    const base = {
      name: 'shared',
      description: 'Shared hook name.',
      order: 0,
      stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null },
    };
    const source: PoHeadlessLifecycleSnapshot = {
      revision: 9,
      ready: true,
      hooks: [
        { ...base, source: 'alpha', event: 'session_start', order: 0 },
        { ...base, source: 'alpha', event: 'session_ready', order: 0 },
        { ...base, source: 'beta', event: 'session_ready', order: 1 },
      ],
      activities: [],
    };
    const members = namespace(() => source).bind(run()) as unknown as LifecycleMembers;
    const result = await members.lifecycle();
    const duplicates = result.diagnostics.filter((note) => note.startsWith('Duplicate hook name'));
    expect(duplicates).toEqual([
      'Duplicate hook name shared on session_ready: 2 distinct registrations retained (alpha, beta), not merged.',
    ]);
    const filtered = await members.lifecycle({ event: 'session_start' });
    expect(filtered.diagnostics.filter((note) => note.startsWith('Duplicate hook name'))).toEqual([]);
  });

  it('surfaces detached ordering metadata and diagnoses cycles, conflicts, disabled hooks and best-effort predecessors', async () => {
    const stats = { calls: 1, errors: 0, totalDurationMs: 2, maxDurationMs: 2, lastDurationMs: 2 };
    const source: PoHeadlessLifecycleSnapshot = {
      revision: 10,
      ready: true,
      hooks: [
        {
          source: 'alpha',
          name: 'first',
          description: 'First hook.',
          event: 'session_ready',
          order: 0,
          ordering: {
            stage: 'guard',
            before: ['missing-optional'],
            after: [],
            concurrent: false,
            batch: 0,
            batchSize: 1,
            cycle: [0, 1],
            crossStageConflicts: ['late-hook'],
            disabled: true,
          },
          stats,
        },
        {
          source: 'beta',
          name: 'second',
          description: 'Second hook.',
          event: 'session_ready',
          order: 1,
          ordering: {
            stage: 'normal',
            before: [],
            after: ['first'],
            concurrent: true,
            batch: 1,
            batchSize: 2,
            cycle: [1, 0],
            bestEffortPredecessor: true,
          },
          stats,
        },
      ],
      activities: [],
    };
    const members = namespace(() => source).bind(run()) as unknown as LifecycleMembers;
    const result = await members.lifecycle();
    expect(result.hooks[0]!.ordering).toEqual(source.hooks[0]!.ordering);
    expect(result.hooks[1]!.ordering).toEqual(source.hooks[1]!.ordering);
    // Mutating returned ordering metadata must not mutate the host snapshot.
    (result.hooks[0]!.ordering!.before as string[]).push('mutated');
    expect(source.hooks[0]!.ordering!.before).toEqual(['missing-optional']);

    const joined = result.diagnostics.join(' ');
    expect(result.diagnostics.filter((note) => note.startsWith('Hook cycle on'))).toHaveLength(1);
    expect(joined).toContain('Hook cycle on session_ready: members [0, 1]');
    expect(joined).toContain('Cross-stage conflict on session_ready: first (alpha) in stage guard');
    expect(joined).toContain('late-hook');
    expect(joined).toContain('Disabled hook on session_ready: first (alpha)');
    expect(joined).toContain('Best-effort predecessor warning on session_ready: second (beta)');
    expect(joined).not.toContain('missing-optional');

    const graph = lifecycleGraph(source, snapshot().packages);
    const firstNode = graph.nodes.find(({ id }) => id === 'hook:session_ready/alpha/0');
    const secondNode = graph.nodes.find(({ id }) => id === 'hook:session_ready/beta/1');
    expect(firstNode?.detail).toContain('Stage: guard. Batch: 1 (size 1, serial).');
    expect(firstNode?.detail).toContain('Before: missing-optional.');
    expect(firstNode?.detail).toContain('Cycle members: 0, 1.');
    expect(firstNode?.detail).toContain('Cross-stage conflicts: late-hook.');
    expect(firstNode?.detail).toContain('Status: disabled (timed out in this generation).');
    expect(secondNode?.detail).toContain('Stage: normal. Batch: 2 (size 2, concurrent).');
    expect(secondNode?.detail).toContain('After: first.');
    expect(secondNode?.detail).toContain('Warning: depends on a best-effort predecessor.');
  });

  it('maps each applied registration to its event and owner, without merging duplicate names', async () => {
    const source = evidence();
    const zero = source.hooks[3]!;
    const evidenceWithZero = {
      ...source,
      hooks: [
        ...source.hooks.slice(0, 3),
        { ...zero, stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null } },
      ],
    };
    const before = structuredClone(evidenceWithZero);
    const packages = snapshot().packages.map((pkg) => ({
      ...pkg,
      owner: { ...pkg.owner, origin: 'personal' as const },
    }));
    const graph = lifecycleGraph(evidenceWithZero, packages);
    expect(lifecycleGraph(evidenceWithZero, packages)).toEqual(graph);
    expect(evidenceWithZero).toEqual(before);
    const hooks = graph.nodes.filter(({ role }) => role === 'hook');
    expect(hooks).toHaveLength(4);
    expect(new Set(hooks.map(({ id }) => id)).size).toBe(4);
    expect(graph.links).toHaveLength(8);
    for (const hook of hooks) {
      expect(graph.links.filter(({ target }) => target === hook.id)).toEqual([
        { source: expect.stringMatching(/^event:/), target: hook.id, kinds: ['runs'] },
      ]);
      expect(graph.links.filter(({ source }) => source === hook.id)).toEqual([
        { source: hook.id, target: expect.stringMatching(/^plugin:/), kinds: ['owned-by'] },
      ]);
    }
    expect(graph.nodes.find(({ id }) => id === 'plugin:example')?.origin).toBe('personal');
    expect(graph.nodes.find(({ id }) => id === 'plugin:other')?.detail).toBe('Plugin origin: unknown.');
    expect(hooks.find(({ label }) => label === 'Hook 1')?.detail).toContain('Timings: not measured.');
    expect(hooks.find(({ label }) => label === 'review')?.detail).toContain('Average: 5 ms. Max: 9 ms. Last: 4 ms.');

    const members = namespace(() => evidenceWithZero).bind(run()) as LifecycleMembers & {
      graph(input: { kind: 'lifecycle' }): Promise<BrainGraph & { kind: 'lifecycle' }>;
      node(input: { id: string }): Promise<BrainNodeView[]>;
    };
    expect(await members.graph({ kind: 'lifecycle' })).toEqual({
      kind: 'lifecycle',
      ...lifecycleGraph(evidenceWithZero, snapshot().packages),
    });
    expect(await members.node({ id: hooks[0]!.id })).toEqual([
      {
        kind: 'lifecycle',
        node: hooks[0],
        links: [
          { kinds: ['runs'], direction: 'in', node: expect.objectContaining({ role: 'event' }) },
          { kinds: ['owned-by'], direction: 'out', node: expect.objectContaining({ role: 'plugin' }) },
        ],
      },
    ]);
  });

  it('reports unavailable hosts and transitional coverage without inventing empty applied inventories', async () => {
    const unsupported = await (namespace().bind(run()) as unknown as LifecycleMembers).lifecycle();
    expect(unsupported).toMatchObject({ revision: null, ready: false, hooks: [], activities: [] });
    expect(unsupported.diagnostics.join(' ')).toMatch(/Coverage gap:.*cannot inspect/);
    const transition = await (
      namespace(() => ({ revision: 8, ready: false, hooks: [], activities: [] })).bind(
        run(),
      ) as unknown as LifecycleMembers
    ).lifecycle({ event: 'session_ready' });
    expect(transition.diagnostics.join(' ')).toMatch(/not coherently applied/);
    expect(transition.diagnostics.join(' ')).not.toMatch(/Unknown event/);
  });

  it('validates before reading the host and preserves foreign-session, Help and abort gates', async () => {
    let reads = 0;
    let active = true;
    const api = namespace(
      () => {
        reads++;
        return evidence();
      },
      () => {
        if (!active) throw new Error('Help inactive');
      },
    );
    expect(() => api.bind(run(undefined, 'two'))).toThrow('another session');
    const controller = new AbortController();
    const members = api.bind(run(controller.signal)) as unknown as LifecycleMembers;
    for (const value of [
      null,
      [],
      'session_ready',
      { event: '' },
      { event: 42 },
      { event: 'Session_ready' },
      { event: 'session-ready' },
      { event: 'a__b' },
      { event: 'a'.repeat(65) },
    ])
      await expect(members.lifecycle(value)).rejects.toThrow();
    expect(reads).toBe(0);
    await members.lifecycle({ event: 'a'.repeat(64) });
    expect(reads).toBe(1);
    active = false;
    await expect(members.lifecycle()).rejects.toThrow('Help inactive');
    active = true;
    controller.abort();
    await expect(members.lifecycle()).rejects.toThrow();
    expect(reads).toBe(1);
  });
});

describe('brain operations', () => {
  const sources: BrainOperationSources = {
    tools: [{ name: 'write', description: 'Writes a file.\nMore detail.', parameters: { type: 'object' } }],
    host: [{ name: 'fs.writeFile', summary: 'Write.', args: '[path: string, bytes: number]' }],
    namespaces: [
      {
        name: 'notes',
        summary: 'Notes.',
        declarations:
          'declare const notes: {\n /** Adds a note. */\n add(input: { text: string }): Promise<void>;\n list(): string[];\n readonly count: number;\n};',
        sync: ['list'],
        bind: () => ({}),
      },
      {
        name: 'browser',
        summary: 'Browser.',
        declarations: 'declare const browser: {\n  click(): Promise<void>;\n};',
        selfDispatch: true,
        operations: [
          { name: 'browser.fill', summary: 'Fill.', args: '[text: string]', facts: ['origin'], fields: ['capture'] },
        ],
        bind: () => ({}),
      },
      { name: 'silent', summary: 'Silent.', declarations: '', selfDispatch: true, bind: () => ({}) },
    ],
    membersOf: (namespace) => createCodemodeRegistry().membersOf?.(namespace) ?? [],
  };

  it('lists direct tools, exec operations, hooked members and declared operations with the hook contract', () => {
    const catalog = brainOperations(sources);
    expect(catalog.hooks).toContain('interface PoOperationBeforeResult');
    expect(catalog.operations).toEqual([
      { kind: 'tool', name: 'write', source: 'tool', summary: 'Writes a file.', args: '[parameters]' },
      {
        kind: 'codemode',
        name: 'fs.writeFile',
        source: 'exec',
        summary: 'Write.',
        args: '[path: string, bytes: number]',
      },
      {
        kind: 'codemode',
        name: 'notes.add',
        source: 'namespace:notes',
        summary: 'Adds a note.',
        args: 'readonly unknown[]',
        signature: 'add(input: { text: string }): Promise<void>',
      },
      {
        kind: 'codemode',
        name: 'browser.fill',
        source: 'namespace:browser',
        summary: 'Fill.',
        args: '[text: string]',
        facts: ['origin'],
        fields: ['capture'],
      },
    ]);
    expect(catalog.notes).toContain('silent dispatches its own operations but declares none.');
  });

  it('filters by exact name or prefix, adding tool schemas only when filtered', () => {
    expect(brainOperations(sources, 'write').operations).toEqual([
      expect.objectContaining({ name: 'write', schema: { type: 'object' } }),
    ]);
    expect(brainOperations(sources, 'notes.').operations.map((operation) => operation.name)).toEqual(['notes.add']);
    expect(brainOperations(sources, 'notes').operations).toEqual([]);
  });

  it('serves the catalog through the namespace, validating the name and refusing hosts without sources', async () => {
    type Operations = { operations(input?: unknown): Promise<{ operations: { name: string }[] }> };
    const bound = (operations?: () => BrainOperationSources) =>
      createBrainNamespace({
        sessionId: 'one',
        service: createBrain({ scope: { snapshot } }),
        assertActive() {},
        ...(operations ? { operations } : {}),
      }).bind(run()) as unknown as Operations;
    const members = bound(() => sources);
    expect((await members.operations({ name: 'fs.writeFile' })).operations.map((entry) => entry.name)).toEqual([
      'fs.writeFile',
    ]);
    await expect(members.operations({ name: 42 })).rejects.toThrow('name must be');
    await expect(bound().operations()).rejects.toThrow('cannot list operations');
  });
});

describe('brain related', () => {
  type Related = {
    start: BrainNode | null;
    candidates?: string[];
    notFound?: true;
    suggestions?: string[];
    resolvedFrom?: string;
    member?: string;
    related: { id: string }[];
    groupedByPlugin: { plugin: string }[];
    clusters: { id: string }[];
    skippedHubs: string[];
    layerStatus: Record<string, string>;
  };
  type Members = {
    related(input?: unknown): Promise<Related>;
    graph(input?: unknown): Promise<BrainGraph & { kind: string }>;
    node(input?: unknown): Promise<BrainNodeView[]>;
  };
  const guide = {
    source: 'example',
    name: 'codemode-how-to-browse',
    kind: 'skill' as const,
    active: true,
    discoverable: true,
  };
  const capabilities = {
    revision: 1,
    ready: true,
    capabilities: [
      { ...guide, when: { domains: ['web'] }, relations: [] },
      { source: 'example', name: 'read', kind: 'tool', active: true, discoverable: true },
    ],
  };
  const lifecycle = {
    revision: 1,
    ready: true,
    hooks: [
      {
        source: 'example',
        name: 'guard',
        description: 'Guard fills.',
        event: 'operation_before',
        order: 0,
        stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null },
      },
    ],
    activities: [],
  } as PoHeadlessLifecycleSnapshot;
  const namespaces = [{ name: 'browser', source: 'example', summary: 'Browse.', guide: 'codemode-how-to-browse' }];
  let reads = 0;
  const bound = (level: 'session' | 'workspace' = 'session', signal?: AbortSignal, sessionId = 'one') =>
    createBrainNamespace({
      sessionId: 'one',
      service: createBrain({
        scope: { snapshot: () => ({ ...snapshot(), scope: level === 'session' ? session : workspace }) },
      }),
      assertActive() {},
      lifecycle: () => {
        reads++;
        return lifecycle;
      },
      session: { inspectCapabilities: () => capabilities as never },
      namespaces: () => namespaces as never,
    }).bind(run(signal, sessionId)) as unknown as Members;

  it('validates before reading and keeps session and abort gates', async () => {
    expect(() => bound('session', undefined, 'two')).toThrow('another session');
    const members = bound();
    reads = 0;
    for (const value of [
      {},
      { id: 'x'.repeat(1025) },
      { id: 'browser', depth: 4 },
      { id: 'browser', depth: 1.5 },
      { id: 'browser', limit: 51 },
      { id: 'browser', limit: 0 },
      { id: 'browser', includeHubs: 'yes' },
      'browser',
    ])
      await expect(members.related(value)).rejects.toThrow();
    expect(reads).toBe(0);
    const controller = new AbortController();
    controller.abort();
    await expect(bound('session', controller.signal).related({ id: 'browser' })).rejects.toThrow();
  });

  it('resolves a member to its namespace and walks to the owner, guide and hook', async () => {
    const result = await bound().related({ id: 'browser.fill' });
    expect(result).toMatchObject({ start: { id: 'namespace:browser' }, resolvedFrom: 'browser.fill', member: 'fill' });
    expect(result.related.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        'plugin:example',
        'skill:example/codemode-how-to-browse',
        'hook:operation_before/example/0',
      ]),
    );
    expect(result.groupedByPlugin[0]?.plugin).toBe('plugin:example');
    expect(result.clusters).toEqual([{ id: 'domain:web', basis: 'domain', plugins: ['plugin:example'] }]);
    expect(result.layerStatus).toMatchObject({ lifecycle: 'included', skills: 'included', prompt: 'unavailable' });
  });

  it('answers a miss with suggestions instead of an empty walk', async () => {
    const result = await bound().related({ id: 'skill:codemode-how-to-brows' });
    expect(result).toMatchObject({ start: null, notFound: true, related: [] });
    expect(result.suggestions).toContain('skill:example/codemode-how-to-browse');
  });

  it('serves kind all for graph and node, keeping node views a list', async () => {
    const members = bound();
    const all = await members.graph({ kind: 'all' });
    expect(all.kind).toBe('all');
    expect(all.nodes.find((node) => node.id === 'tool:read')?.role).toBe('tool');
    expect(all.nodes.some((node) => node.role === 'hook')).toBe(true);
    const views = await members.node({ id: 'hook:guard', kind: 'all' });
    expect(views.map((view) => [view.kind, view.node.id])).toEqual([['all', 'hook:operation_before/example/0']]);
    expect((await members.node({ id: 'po-browse-missing', kind: 'all' })).length).toBe(0);
    expect((await members.node({ id: 'example' })).map((view) => view.kind)).toEqual(['web', 'lifecycle', 'skills']);
    // A tool exists only in the merged map, so an unscoped lookup still finds it.
    expect((await members.node({ id: 'tool:read' })).map((view) => [view.kind, view.node.id])).toEqual([
      ['all', 'tool:read'],
    ]);
  });

  it('preserves the unified graph contract across graph, node and related', async () => {
    const name = 'use-browser';
    const skill = { ...guide, name, description: 'Automate browsing.' };
    const shadow = { ...skill, source: '@test/shadow', active: false, description: 'Legacy browser guide.' };
    const capabilities: PoHeadlessCapabilitySnapshot = {
      revision: 1,
      ready: true,
      capabilities: [
        {
          ...guide,
          description: 'Browse pages.',
          relations: [
            { kind: 'requires', skill: name, evidence: 'declared' },
            { kind: 'references', skill: name, evidence: 'link' },
          ],
        },
        skill,
        shadow,
        { source: 'example', name: 'read', kind: 'tool', active: true, discoverable: true, description: 'Read files.' },
        { source: 'example', name: 'old', kind: 'tool', active: false, discoverable: false, description: 'Old tool.' },
      ],
    };
    const source = snapshot();
    source.services = ['browser', 'internal'].map((name) => ({
      id: `${session.id}:service:${name}`,
      name,
      scope: session,
      visibleFrom: session,
      owner,
      public: true,
      description: `${name} service.`,
    }));
    const members = createBrainNamespace({
      sessionId: 'one',
      service: createBrain({ scope: { snapshot: () => source } }),
      assertActive() {},
      lifecycle: () => lifecycle,
      session: { inspectCapabilities: () => capabilities },
      namespaces: () => [{ ...namespaces[0]!, equivalentService: 'browser', declarations: '', portable: true }],
    }).bind(run()) as unknown as Members;
    const graph = await members.graph({ kind: 'all' });
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const node of graph.nodes) {
      expect(node.id).toMatch(new RegExp(`^${node.role}:[^\\[]`, 'u'));
      if (node.role === 'service') {
        const backing = graph.links.some(
          (link) =>
            link.target === node.id &&
            link.kinds.includes('equivalent-of') &&
            byId.get(link.source)?.role === 'namespace',
        );
        expect(node.detail.includes('Callable from code mode')).toBe(backing);
      }
    }
    for (const link of graph.links) {
      expect(link.kinds.length).toBeGreaterThan(0);
      expect(BRAIN_LINK_KINDS).toEqual(expect.arrayContaining(link.kinds));
      expect(byId.has(link.source) && byId.has(link.target)).toBe(true);
    }
    for (const [id, description] of [
      ['service:browser', 'browser service.'],
      ['service:internal', 'internal service.'],
      ['namespace:browser', 'Browse.'],
      ['hook:operation_before/example/0', 'Guard fills.'],
      ['tool:read', 'Read files.'],
      ['tool:old', 'Old tool.'],
      [`skill:example/${guide.name}`, 'Browse pages.'],
      [`skill:example/${name}`, skill.description],
      [`skill:${shadow.source}/${name}`, shadow.description],
    ])
      expect(byId.get(id)?.detail).toContain(description);
    expect(byId.get(`skill:${shadow.source}/${name}`)?.detail).not.toContain(skill.description);
    expect(byId.get(`skill:example/${name}`)?.detail).not.toContain(shadow.description);
    expect(graph.links).toContainEqual(
      expect.objectContaining({
        source: 'namespace:browser',
        target: 'service:browser',
        kinds: ['equivalent-of'],
      }),
    );

    const id = `skill:example/${guide.name}`;
    const target = `skill:example/${name}`;
    const relation = { kinds: ['requires', 'references'], evidence: ['declared', 'link'] };
    expect(graph.links).toContainEqual(expect.objectContaining({ source: id, target, ...relation }));
    const [view] = await members.node({ id, kind: 'all' });
    expect(view?.node).toEqual(byId.get(id));
    expect(view?.links).toContainEqual({ direction: 'out', node: byId.get(target), ...relation });
    expect(await members.node({ id: `skill:${JSON.stringify(['example', guide.name])}`, kind: 'all' })).toEqual([view]);
    expect((await members.related({ id: 'hook:["operation_before","example",0]' })).start).toEqual(
      byId.get('hook:operation_before/example/0'),
    );
    const walk = await members.related({ id, depth: 1 });
    expect(walk.start).toEqual(byId.get(id));
    expect(walk.related).toContainEqual(expect.objectContaining({ id: target, path: [id, target] }));
    expect((await members.related({ id: `skill:${name}` })).candidates?.sort()).toEqual([
      `skill:${shadow.source}/${name}`,
      target,
    ]);
  });

  it('gives every lifecycle event a distinct description', () => {
    const descriptions = Object.values(BRAIN_EVENT_DESCRIPTIONS);
    // The map is also checked exhaustively against PoHeadlessEventName at compile time.
    expect(new Set(descriptions).size).toBe(descriptions.length);
    for (const description of descriptions) expect(description).toMatch(/\S/u);
  });

  it('marks session layers out of scope outside a session', async () => {
    expect((await bound('workspace').related({ id: 'example' })).layerStatus).toEqual({
      backend: 'included',
      web: 'included',
      native: 'included',
      lifecycle: 'not-in-scope',
      prompt: 'not-in-scope',
      skills: 'not-in-scope',
      peers: 'not-in-scope',
    });
  });

  it('declares related and the all selection', () => {
    const { declarations } = createBrainNamespace({
      sessionId: 'one',
      service: createBrain({ scope: { snapshot } }),
      assertActive() {},
    });
    expect(declarations).toContain('related(input: { id: string; depth?: 1 | 2 | 3');
    expect(declarations).toContain("type GraphSelection = GraphKind | 'latent' | 'all'");
    expect(declarations).toContain("kind?: 'inject' | 'follow'");
  });

  it('emits uses edges (weight 3) for usesServices, ranks contributor @codemode:scaffold skills in related, and stays under 64 KiB with >30 contributors', async () => {
    expect(brainEdgeWeight(['uses'])).toBe(3);
    const buildMembers = (extraContributors: number) => {
      const contributors = [
        { pkg: '@agimon-ai/po-style-system', skill: 'codemode-how-to-style-system', active: true },
        { pkg: '@agimon-ai/po-workflow', skill: 'codemode-how-to-workflow', active: true },
        { pkg: '@agimon-ai/po-workflow', skill: 'help-how-to-workflow', active: false },
        { pkg: '@agimon-ai/po-spreadsheet', skill: 'codemode-how-to-spreadsheet', active: true },
        ...Array.from({ length: extraContributors }, (_, index) => ({
          pkg: `@acme/contrib-${index}`,
          skill: `codemode-how-to-contrib-${index}`,
          active: true,
        })),
      ];
      const source: BrainServicesSnapshot = {
        ...snapshot(),
        services: [
          {
            id: 'service-scaffold',
            name: 'po/scaffold',
            scope: global,
            visibleFrom: global,
            owner: { kind: 'package', packageName: '@agimon-ai/po-scaffold', origin: 'po' },
            public: true,
            description: 'Scaffold template registry.',
          },
        ],
        consumers: contributors.map((item, index) => ({
          id: `consumer-${index}`,
          name: item.pkg,
          scope: global,
          owner: { kind: 'package', packageName: item.pkg, origin: 'po' },
        })),
        edges: contributors.map((_, index) => ({
          consumer: `consumer-${index}`,
          service: 'service-scaffold',
          name: 'po/scaffold',
          status: 'resolved',
        })),
      };
      const capabilities: PoHeadlessCapabilitySnapshot = {
        revision: 1,
        ready: true,
        capabilities: [
          {
            kind: 'skill',
            name: 'codemode-how-to-scaffold',
            source: '@agimon-ai/po-scaffold',
            active: true,
            discoverable: true,
            description: 'Create files from template sets.',
            relations: [],
          },
          ...contributors.map((item) => ({
            kind: 'skill' as const,
            name: item.skill,
            source: item.pkg,
            active: item.active,
            discoverable: true,
            description: `Guide for ${item.pkg}.`,
            relations: [],
            codemodeLinks: [{ namespace: 'scaffold', evidence: 'link' as const }],
          })),
        ],
      };
      return createBrainNamespace({
        sessionId: 'one',
        service: createBrain({ scope: { snapshot: () => source } }),
        assertActive() {},
        session: { inspectCapabilities: () => capabilities },
        namespaces: () => [
          {
            name: 'scaffold',
            source: '@agimon-ai/po-scaffold',
            summary: 'Render template sets.',
            guide: 'codemode-how-to-scaffold',
            usesServices: ['po/scaffold'],
            declarations: '',
            portable: true,
          },
        ],
      }).bind(run()) as unknown as Members;
    };

    // Composed preset (Help-off: ungated codemode-how-to-workflow active, help-how-to-workflow inactive).
    const presetMembers = buildMembers(0);
    const [nodeView] = await presetMembers.node({ id: 'namespace:scaffold', kind: 'all' });
    expect(nodeView).toBeDefined();
    expect(nodeView!.links).toContainEqual(
      expect.objectContaining({
        direction: 'out',
        kinds: ['uses'],
        node: expect.objectContaining({ id: 'service:po/scaffold' }),
      }),
    );
    expect(nodeView!.links).toContainEqual(
      expect.objectContaining({
        direction: 'out',
        kinds: ['guides'],
        node: expect.objectContaining({ id: 'skill:@agimon-ai/po-scaffold/codemode-how-to-scaffold' }),
      }),
    );
    // usesServices does not mark the service as an equivalent.
    const serviceNode = nodeView!.links.find((l) => l.node.id === 'service:po/scaffold')?.node;
    expect(serviceNode?.detail).not.toContain('Callable from code mode');

    const related = await presetMembers.related({ id: 'namespace:scaffold' });
    const relatedIds = related.related.map((entry) => entry.id);
    expect(relatedIds).toContain('skill:@agimon-ai/po-style-system/codemode-how-to-style-system');
    expect(relatedIds).toContain('skill:@agimon-ai/po-workflow/codemode-how-to-workflow');
    expect(relatedIds).toContain('skill:@agimon-ai/po-spreadsheet/codemode-how-to-spreadsheet');

    // >30-contributor scale fixture stays well under the 64 KiB exec result cap.
    const scaleMembers = buildMembers(32);
    const [scaleNodeView] = await scaleMembers.node({ id: 'namespace:scaffold', kind: 'all' });
    expect(Buffer.byteLength(JSON.stringify(scaleNodeView), 'utf8')).toBeLessThan(65_536);
  });
});
