import type { PoHeadlessHook, PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type LoadedServerPackage } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AuthorCatalog } from '../../src/services/authorCatalog/type';
import { createAuthorGuides, type AuthorGuideHost } from '../../src/services/authorGuides';
import { createAuthorService } from '../../src/services/authorService';

const BASE = 'codemode-how-to-author';

const catalog = (): AuthorCatalog => ({
  open: vi.fn(async (path: string) => ({ path, byteLength: 0 })),
  describe: vi.fn(async () => ({ catalogToken: '', tools: [] })),
  execute: vi.fn(async (input) => ({ catalogToken: input.catalogToken, name: input.name, result: null })),
});

/** Records live registrations by name, and every register and dispose call. */
function fakeAgent() {
  const live = new Map<string, PoHeadlessResource>();
  const hooks: PoHeadlessHook[] = [];
  const calls: string[] = [];
  const agent: AuthorGuideHost = {
    registerResource(resource) {
      calls.push(`+${resource.name}`);
      live.set(resource.name, resource);
      return {
        dispose() {
          calls.push(`-${resource.name}`);
          live.delete(resource.name);
        },
      };
    },
    registerHook(hook) {
      hooks.push(hook);
      return { dispose: () => void hooks.splice(hooks.indexOf(hook), 1) };
    },
  };
  const fire = async (event: PoHeadlessHook['event']) => {
    for (const hook of hooks.filter((entry) => entry.event === event))
      await (hook.handle as (payload: unknown, context: unknown) => unknown)({}, {});
  };
  return { agent, live, hooks, calls, fire };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const canvas = (alias: string, path: string) => ({ alias, path });

describe('Author guides', () => {
  it('discloses the pinned base guide and one unpinned guide per open type, applying only differences', async () => {
    const { agent, live, calls } = fakeAgent();
    const service = createAuthorService(catalog());
    const guides = createAuthorGuides(agent, service, nodePackageResource);
    await tick();
    expect([...live.keys()]).toEqual([BASE]);
    expect(live.get(BASE)!.pinned).toBeUndefined();

    service.changed([canvas('a', 'a.md')]);
    await tick();
    expect([...live.keys()]).toEqual([BASE, `${BASE}-markdown`]);
    expect(live.get(BASE)).toMatchObject({ kind: 'skill', pinned: true });
    expect('when' in live.get(BASE)!).toBe(false);
    expect(live.get(`${BASE}-markdown`)).toMatchObject({ kind: 'skill' });
    expect(live.get(`${BASE}-markdown`)!.pinned).toBeUndefined();
    expect(await live.get(`${BASE}-markdown`)!.read({} as never)).toContain(`name: ${BASE}-markdown`);
    expect(await live.get(BASE)!.read({} as never)).toContain(`name: ${BASE}\n`);

    calls.length = 0;
    service.changed([canvas('a', 'a.md'), canvas('b', 'b.md')]);
    await tick();
    expect(calls).toEqual([]);

    service.changed([canvas('a', 'a.md'), canvas('b', 'b.md'), canvas('c', 'c.png')]);
    await tick();
    expect(calls).toEqual([`+${BASE}-image`]);
    expect(live.get(BASE)!.description).toContain(`markdown (load ${BASE}-markdown), image (load ${BASE}-image)`);

    calls.length = 0;
    service.changed([]);
    await tick();
    expect(calls.sort()).toEqual([`+${BASE}`, `-${BASE}`, `-${BASE}-image`, `-${BASE}-markdown`].sort());
    expect([...live.keys()]).toEqual([BASE]);
    expect(live.get(BASE)!.pinned).toBeUndefined();
    guides.dispose();
  });

  it('coalesces a burst of changes into one update', async () => {
    const { agent, calls } = fakeAgent();
    const service = createAuthorService(catalog());
    createAuthorGuides(agent, service);
    service.changed([canvas('a', 'a.md')]);
    service.changed([]);
    service.changed([canvas('a', 'a.md')]);
    await tick();
    expect(calls).toEqual([`+${BASE}`, `+${BASE}-markdown`]);
  });

  it('gives a type without capabilities only the base guide', async () => {
    const { agent, live } = fakeAgent();
    const service = createAuthorService(catalog());
    createAuthorGuides(agent, service);
    service.changed([canvas('clip', 'clip.mp4')]);
    await tick();
    expect([...live.keys()]).toEqual([BASE]);
    expect(live.get(BASE)!.description).toContain('Open now: video.');
  });

  it("registers a plugin type's own guide and drops it with the type", async () => {
    const { agent, live } = fakeAgent();
    const service = createAuthorService(catalog());
    createAuthorGuides(agent, service);
    const guide: PoHeadlessResource = { name: `${BASE}-diagram`, kind: 'skill', read: () => '# Diagram' };
    const registration = service.registerCanvasType({ type: 'diagram', match: (p) => p.endsWith('.diagram'), guide });
    service.changed([canvas('flow', 'x.diagram')]);
    await tick();
    expect(live.get(`${BASE}-diagram`)).toBe(guide);
    registration.dispose();
    await tick();
    expect([...live.keys()]).toEqual([BASE]);
  });

  it('holds changes during a turn and applies them after agent_end', async () => {
    const { agent, live, fire } = fakeAgent();
    const service = createAuthorService(catalog());
    createAuthorGuides(agent, service);
    await fire('before_agent_start');
    service.changed([canvas('a', 'a.md')]);
    await tick();
    expect(live.size).toBe(0);
    await fire('agent_end');
    expect(live.size).toBe(0);
    await tick();
    expect([...live.keys()]).toEqual([BASE, `${BASE}-markdown`]);
  });

  it('disposes every guide and hook with the code-mode injection', async () => {
    const { agent, live, hooks } = fakeAgent();
    const service = createAuthorService(catalog());
    const guides = createAuthorGuides(agent, service);
    service.changed([canvas('a', 'a.md')]);
    await tick();
    expect(live.size).toBe(2);
    guides.dispose();
    expect(live.size).toBe(0);
    expect(hooks).toEqual([]);
    service.changed([canvas('b', 'b.png')]);
    await tick();
    expect(live.size).toBe(0);
  });
});

describe('a canvas opened while the prompt is being prepared', () => {
  const declaration: LoadedServerPackage['declaration'] = {
    packageName: '@agimon-ai/po-author',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session'],
    required: true,
    owners: [{ preset: 'development', layer: 'default' }],
  };
  const hosts: HeadlessHost[] = [];
  const scopes: PoServerScope[] = [];
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    for (const scope of scopes.splice(0)) await scope.dispose();
  });

  /** A real headless host; `during` runs inside a later package's before_agent_start hook. */
  async function setup() {
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const root = await PoServerScope.open('session', hostScope);
    scopes.push(root, hostScope);
    const errors: unknown[] = [];
    const host = new HeadlessHost(root, {
      candidates: [declaration],
      selection: { preset: 'development', activeLayers: [], domains: [] },
      context: (selection) => ({ selection, sessionId: 'session-1' }) as never,
      applyTools: () => undefined,
      applyResources: () => undefined,
      onError: (error) => errors.push(error),
    });
    hosts.push(host);
    const service = createAuthorService(catalog());
    const state: { during?: () => Promise<void> } = {};
    // The owner view the scope hands po-author's root; its registrations carry the package.
    const agent = host.forOwner(declaration!, (cleanup) => cleanups.push(cleanup));
    createAuthorGuides(agent, service);
    agent.registerHook({ event: 'before_agent_start', handle: async () => state.during?.() });
    host.setAvailableSources([declaration.packageName]);
    await host.select({});
    // What the session host does to build one system prompt.
    const prepare = async () => {
      const resources = await host.readResources();
      await host.dispatchHook('before_agent_start', { systemPrompt: '' });
      return resources.map((resource) => resource.name);
    };
    return { host, service, state, prepare, errors };
  }

  it('does not fail the turn, and is disclosed after the turn ends', async () => {
    const { host, service, state, prepare } = await setup();
    state.during = async () => {
      service.changed([canvas('shot', 'b.png')]);
      await tick();
    };
    await expect(prepare()).resolves.toEqual([BASE]);
    state.during = undefined;
    await host.dispatchHook('agent_end', { messages: [] });
    await tick();
    await host.settled();
    expect(await prepare()).toEqual(expect.arrayContaining([BASE, `${BASE}-image`]));
  });

  it('stops quietly when a plugin type unregisters after the host is gone', async () => {
    const { host, service } = await setup();
    const plugin = service.registerCanvasType({
      type: 'spreadsheet',
      match: (path) => path.endsWith('.xlsx'),
      guide: { name: `${BASE}-spreadsheet`, description: 'Sheets.', kind: 'skill', read: () => '# Sheets' },
    });
    service.changed([canvas('book', 'book.xlsx')]);
    await tick();
    const uncaught: unknown[] = [];
    const record = (error: unknown) => uncaught.push(error);
    process.prependListener('uncaughtException', record);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let warnings: unknown[][] = [];
    try {
      // Session teardown: the kernel goes first, then the plugin's inject cleanup drops its type,
      // which swaps the open canvas to the built-in xlsx guide.
      await host.close();
      plugin.dispose();
      await tick();
      service.changed([]);
      await tick();
      warnings = [...warn.mock.calls];
    } finally {
      process.removeListener('uncaughtException', record);
      warn.mockRestore();
    }
    expect(uncaught).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain('The headless host is disposed');
  });
});
