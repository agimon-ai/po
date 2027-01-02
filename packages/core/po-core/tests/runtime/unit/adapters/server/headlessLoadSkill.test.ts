import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Api,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { PO_CODEMODE_CATALOG_CONTRACT } from '../../../../../src/exports/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessCondition,
  type PoHeadlessSelection,
  PO_LOAD_SKILL_TOOL,
  PO_SEARCH_SKILLS_TOOL,
  type PoHeadlessTool,
} from '../../../../../src/exports/headless';
import type { LoadedServerPackage } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { PO_ISOLATE_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { serveSessionApis } from '../../../../../src/server/packageApiServer';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { buildContextDetail } from '../../../../../src/services/contextDetail';
import { projectContext } from '../../../../../src/services/contextProjection';
import { formatSkillsForSystemPrompt } from '../../../../../src/services/skillPrompt';
import {
  HeadlessHost,
  describeSkillTool,
  systemPromptSkills,
} from '../../../../../src/systems/main/adapters/headlessHost';
import { createHeadlessSessionHost } from '../../../../../src/systems/main/adapters/headlessSessionHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function response(content: AssistantMessage['content'], stopReason: 'stop' | 'toolUse') {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: 'start', partial: message });
  stream.push({ type: 'done', reason: stopReason, message });
  stream.end();
  return stream;
}

function fixtureRuntime(streamSimple: Models['streamSimple']): ModelRuntime {
  return {
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getModels: () => [model],
    getAvailable: async () => [model],
    streamSimple,
  } as unknown as ModelRuntime;
}

describe('the session load_skill tool', () => {
  it.each([1, 20, 21])(
    'adapts the model and external tool descriptions for %i skills, and loads by name',
    async (count) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-load-skill-'));
      const contexts: Array<{ systemPrompt?: string; tools?: Array<{ name: string; description: string }> }> = [];
      const responses = [
        response(
          [
            {
              type: 'toolCall',
              id: 'load-1',
              name: PO_LOAD_SKILL_TOOL,
              arguments: { name: 'codemode-how-to-fixture' },
            },
          ],
          'toolUse',
        ),
        response([{ type: 'text', text: 'done' }], 'stop'),
      ];
      const loaded: Array<string | undefined> = [];
      const streamSimple = vi.fn<Models['streamSimple']>((_model, requestContext) => {
        contexts.push({
          ...requestContext,
          systemPrompt: getCurrentSystemPrompt(requestContext.messages),
          tools: getCurrentTools(requestContext.messages),
        } as never);
        const next = responses.shift();
        if (next === undefined) throw new Error('Test provider ran out of responses');
        return next;
      });
      const skills: LoadedServerPackage = {
        retained: true,
        initiallyEligible: true,
        declaration: {
          packageName: '@test/skills',
          entry: './server.ts',
          module: './server.mjs',
          scopes: ['session'],
          required: true,
          owners: [{ preset: 'development', layer: 'tools' }],
        },
        plugin: headlessPlugin('@test/skills', (host) => {
          // No path: without the tool such a skill would never be listed.
          host.registerResource({
            name: 'fixture-skill',
            description: 'Fixture skill',
            kind: 'skill',
            read: () => 'fixture instructions',
          });
          host.registerResource({
            name: 'codemode-how-to-fixture',
            description: 'Always relevant namespace guide',
            kind: 'skill',
            pinned: true,
            path: '/skills/codemode-how-to-fixture/SKILL.md',
            read: () => 'pinned instructions',
          });
          for (let index = 1; index < count; index++)
            host.registerResource({
              name: `skill-${index}`,
              description: `Description ${index}`,
              kind: 'skill',
              path: `/skills/skill-${index}/SKILL.md`,
              when: index === 20 ? { domain: 'extra' } : undefined,
              read: () => 'extra instructions',
            });
          host.registerTool({
            name: PO_SEARCH_SKILLS_TOOL,
            description: 'Search skills.',
            parameters: Type.Object({}),
            execute: async () => ({ content: [{ type: 'text', text: 'results' }] }),
          });
          host.registerTool({
            name: PO_LOAD_SKILL_TOOL,
            description: 'Load a skill.',
            when: { state: { mode: 'skills' } },
            parameters: Type.Object({ name: Type.String() }),
            execute: async (_id, { name }) => {
              loaded.push(host.readSkill(String(name)));
              return { content: [{ type: 'text', text: host.readSkill(String(name)) ?? 'missing' }] };
            },
          });
        }),
      };
      vi.spyOn(ModelRuntime, 'create').mockResolvedValue(fixtureRuntime(streamSimple));
      vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());

      const session = await createHeadlessSessionHost({
        platform: createNodePlatform({ sessionsRoot: root }),
        cwd: root,
        repoRoot: root,
        sessionId: 'headless-load-skill-test',
        sessionName: 'Skills',
        launch: { systemPrompt: 'base' },
        environment: {},
        candidates: [skills.declaration],
        selection: {
          preset: 'development',
          activeLayers: ['tools'],
          domains: ['extra'],
          state: { mode: ['skills'] },
        },
        onNotice: vi.fn(),
      });
      const apis = await serveSessionApis({
        platform: createNodePlatform(),
        sessionId: 'headless-load-skill-test',
        cwd: root,
        internalToken: 'internal',
        hubToken: 'hub',
        environment: {},
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        apis: [],
        packages: [skills],
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
        onNotice: vi.fn(),
      });
      let closed: PromiseSettledResult<unknown>[] = [];
      try {
        await session.runtime.setModel({ provider: model.provider, id: model.id });
        await session.runtime.prompt('load it');

        const tool = contexts[0]?.tools?.find(({ name }) => name === PO_LOAD_SKILL_TOOL);
        const search = contexts[0]?.tools?.find(({ name }) => name === PO_SEARCH_SKILLS_TOOL);
        if (count <= 20) {
          expect(search).toBeUndefined();
          expect(tool?.description).toContain('<name>fixture-skill</name>');
          expect(tool?.description).toContain('<description>Fixture skill</description>');
        } else {
          expect(tool?.description).not.toContain('<available_skills>');
          expect(tool?.description).toContain(PO_SEARCH_SKILLS_TOOL);
          expect(search?.description).toContain('<name>fixture-skill</name>');
          expect(search?.description).toContain('<name>skill-20</name>');
          expect(search?.description).not.toContain('Fixture skill');
          expect(search?.description).not.toContain('Description 20');
        }
        const surface = session.toolSurface.readSurface();
        expect(surface.tools.find(({ name }) => name === PO_LOAD_SKILL_TOOL)?.description).toBe(tool?.description);
        expect(surface.tools.find(({ name }) => name === PO_SEARCH_SKILLS_TOOL)?.description).toBe(search?.description);
        expect(contexts[0]?.systemPrompt).toContain('<name>codemode-how-to-fixture</name>');
        expect(contexts[0]?.systemPrompt).not.toContain('<name>fixture-skill</name>');
        expect(contexts[0]?.systemPrompt).not.toContain('pinned instructions');
        // load_skill reads by name, so the listing carries no path.
        expect(contexts[0]?.systemPrompt).not.toContain('/skills/codemode-how-to-fixture/SKILL.md');
        expect(tool?.description).not.toContain('codemode-how-to-fixture');
        expect(search?.description ?? '').not.toContain('codemode-how-to-fixture');
        expect(session.host!.listSkills()).toHaveLength(count);
        expect(loaded).toEqual(['pinned instructions']);
        const checkAccounting = () => {
          const host = session.host!;
          const countTokens = (text: string) => text.length;
          const inventory = host.getContextInventory(undefined, countTokens);
          expect(inventory.skills.length).toBeGreaterThan(0);
          expect(
            inventory.skills.find((skill) => skill.name === 'codemode-how-to-fixture')?.promptTokens,
          ).toBeGreaterThan(0);
          expect(
            inventory.skills
              .filter((skill) => skill.name !== 'codemode-how-to-fixture')
              .every((skill) => skill.promptTokens === 0),
          ).toBe(true);
          const selection = host.context.selection;
          const projection = projectContext({
            revision: 1,
            preset: selection.preset,
            domains: selection.domains,
            groups: [],
            ...inventory,
            countTokens,
          });
          const rows = projection.groups.flatMap((group) => group.items);
          expect(rows.filter((item) => item.itemKind === 'skill')).toHaveLength(inventory.skills.length);
          expect(
            rows
              .filter((item) => item.itemKind === 'skill' && item.name !== 'codemode-how-to-fixture')
              .every((item) => item.active && item.tokens === 0),
          ).toBe(true);
          expect(projection.totalTokens).toBe(
            rows.filter((item) => item.active).reduce((sum, item) => sum + item.tokens, 0),
          );
          expect(projection.inactiveTokens).toBe(
            rows.filter((item) => item.itemKind === 'tool' && !item.active).reduce((sum, item) => sum + item.tokens, 0),
          );
          const details = buildContextDetail({ ...inventory, countTokens });
          expect(details.find((item) => item.itemKind === 'skill' && item.name === 'fixture-skill')).toMatchObject({
            active: true,
            tokens: 0,
            body: 'fixture instructions',
          });
        };
        checkAccounting();
        if (count === 21) {
          await session.host!.changeSelection({ axis: 'domains', domains: [] });
          const flat = session.toolSurface.readSurface();
          expect(flat.tools.some(({ name }) => name === PO_SEARCH_SKILLS_TOOL)).toBe(false);
          const flatLoad = flat.tools.find(({ name }) => name === PO_LOAD_SKILL_TOOL)!;
          expect(flatLoad.description).toContain('<description>Fixture skill</description>');
          expect(flatLoad.description).not.toContain('<name>skill-20</name>');
          checkAccounting();
          await session.host!.changeSelection({ axis: 'domains', domains: ['extra'] });
          const expanded = session.toolSurface.readSurface();
          expect(expanded.tools.find(({ name }) => name === PO_SEARCH_SKILLS_TOOL)?.description).toBe(
            search?.description,
          );
          expect(expanded.tools.find(({ name }) => name === PO_LOAD_SKILL_TOOL)?.description).toBe(tool?.description);
          checkAccounting();
        }
        // Without an active loader, only path-bearing listings actually enter the prompt.
        await session.host!.changeSelection({ axis: 'state', key: 'mode', values: [] });
        const fallback = session.host!.getContextInventory(undefined, (text) => text.length);
        expect(fallback.skills.find((skill) => skill.name === 'fixture-skill')?.promptTokens).toBe(0);
        expect(
          fallback.skills.filter((skill) => skill.name !== 'fixture-skill').every((skill) => skill.promptTokens! > 0),
        ).toBe(true);
      } finally {
        // Clean up everything first, then fail the test on any disposal or shutdown error.
        closed = await Promise.allSettled([session.dispose(), apis.close()]);
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
      }
      const failures = closed.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (failures.length > 0) throw new AggregateError(failures, 'Test cleanup failed.');
    },
  );
});

describe('headless skill selection', () => {
  it('deactivates all sources before package cleanup across a stop and second wake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-wake-'));
    const platform = createNodePlatform({ sessionsRoot: root });
    const sessionId = 'headless-wake-test';
    const onNotice = vi.fn();
    const sources = ['read', 'write'];
    const released: string[] = [];
    const packages: LoadedServerPackage[] = sources.map((packageName) => ({
      retained: true,
      initiallyEligible: true,
      declaration: {
        packageName,
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'development', layer: 'default' }],
      },
      plugin: headlessPlugin(packageName, (host) => () => {
        released.push(packageName);
        // File namespace cleanup republishes restrictions if another source is still active.
        const remaining = sources.filter((source) => source !== packageName && host.isSourceActive(source));
        if (remaining.length)
          host.registerToolRestriction({ excludedTools: remaining, reason: 'superseded', localOnly: true });
      }),
    }));
    const wake = async () => {
      const common = { platform, sessionId, cwd: root, environment: {}, onNotice };
      const session = await createHeadlessSessionHost({
        ...common,
        repoRoot: root,
        sessionName: 'Wake',
        launch: { systemPrompt: 'base' },
        candidates: packages.map(({ declaration }) => declaration),
        selection: { preset: 'development', activeLayers: [], domains: [] },
      });
      const apis = await serveSessionApis({
        ...common,
        internalToken: 'internal',
        hubToken: 'hub',
        apis: [],
        packages,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
        preparePackages: session.preparePackages,
        activatePackages: session.activatePackages,
        canDispatch: session.canDispatch,
      });
      const host = session.host!;
      try {
        expect(sources.map((source) => host.isSourceActive(source))).toEqual([true, true]);
        await session.dispose();
        expect(sources.map((source) => host.isSourceActive(source))).toEqual([false, false]);
      } finally {
        await session.dispose();
        await apis.close();
      }
      await host.close();
      expect(sources.map((source) => host.isSourceActive(source))).toEqual([false, false]);
    };
    try {
      vi.spyOn(ModelRuntime, 'create').mockResolvedValue(fixtureRuntime(vi.fn()));
      vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
      await wake();
      await wake();
      expect(released.sort()).toEqual(['read', 'read', 'write', 'write']);
      expect(onNotice.mock.calls.flat().join(' ')).not.toMatch(/open_failed|ENOENT|kernel is disposed/i);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports active default and layer owners across selection changes', async () => {
    const hostScope = await PoServerScope.open('host');
    bindGenerationContext(createNodePlatform().asyncContext);
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const root = await PoServerScope.open('session', hostScope);
    const candidate = (packageName: string, layer: string): LoadedServerPackage['declaration'] => ({
      packageName,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: ['development', 'writing'].map((preset) => ({ preset, layer })),
    });
    const host = new HeadlessHost(root, {
      candidates: [candidate('default', 'default'), candidate('workflow', 'workflow')],
      selection: { preset: 'development', activeLayers: [], domains: [] },
      context: (selection) => ({ selection }) as never,
      applyTools: () => undefined,
      applyResources: () => undefined,
    });
    host.setAvailableSources(['default', 'workflow']);
    try {
      await host.select({});
      expect(host.isSourceActive('default')).toBe(true);
      expect(host.isSourceActive('workflow')).toBe(false);
      expect(host.isSourceActive('unknown')).toBe(false);
      await host.select({ activeLayers: ['workflow'] });
      expect(host.isSourceActive('workflow')).toBe(true);
      await host.changeSelection({ axis: 'preset', preset: 'writing' });
      expect(host.isSourceActive('default')).toBe(true);
      await host.select({ activeLayers: [] });
      expect(host.isSourceActive('workflow')).toBe(false);
      expect(host.isSourceActive('default')).toBe(true);
      await host.changeSelection({ axis: 'preset', preset: 'disabled' });
      expect(host.isSourceActive('default')).toBe(false);
    } finally {
      await root.dispose();
    }
  });

  it('does not let a same-name non-skill hide a skill from load_skill', () => {
    const description = describeSkillTool({ name: PO_LOAD_SKILL_TOOL, description: 'Load.' }, [
      { source: 'fixture', kind: 'context', name: 'same', text: 'context' },
      { source: 'fixture', kind: 'skill', name: 'same', description: 'Visible', text: 'instructions' },
    ]);
    expect(description).toContain('<name>same</name>');
    expect(description).toContain('<description>Visible</description>');
  });

  it('lists every skill with its path when no loader can read it by name', () => {
    const resource = (name: string, pinned?: true) => ({
      source: 'fixture',
      kind: 'skill' as const,
      name,
      description: name,
      path: `/skills/${name}/SKILL.md`,
      text: 'body',
      ...(pinned ? { pinned } : {}),
    });
    const resources = [resource('plain'), resource('pinned', true)];
    const listed = (hasLoader: boolean) =>
      formatSkillsForSystemPrompt(
        systemPromptSkills(resources, hasLoader).map(({ name, description, path: filePath }) => ({
          name,
          description: description ?? '',
          filePath: filePath!,
        })) as never,
        !hasLoader,
      );
    expect(listed(false)).toContain('<location>/skills/plain/SKILL.md</location>');
    expect(listed(false)).toContain('<location>/skills/pinned/SKILL.md</location>');
    expect(listed(true)).not.toContain('<location>');
    expect(listed(true)).not.toContain('<name>plain</name>');
    expect(listed(true)).toContain('<name>pinned</name>');
  });

  it('counts the code-mode skills namespace as a loader only where exec binds it', async () => {
    for (const liveObjects of [true, false]) {
      const top = await PoServerScope.open('host');
      await top.bind(PO_ISOLATE_CONTRACT, { liveObjects, run: vi.fn() } as never);
      bindGenerationContext(createNodePlatform().asyncContext);
      await top.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
      const root = await PoServerScope.open('session', top);
      await root.bind(PO_CODEMODE_CATALOG_CONTRACT, { list: () => [{ name: 'skills', skillLoader: true }] } as never);
      const host = new HeadlessHost(root, {
        candidates: [],
        selection: { preset: 'development', activeLayers: [], domains: [] },
        context: (selection) => ({ selection }) as never,
        applyTools: () => undefined,
        applyResources: () => undefined,
      });
      try {
        // Without load_skill the prompt keeps every skill path unless skills.load can read by name.
        expect(host.hasSkillLoader()).toBe(liveObjects);
      } finally {
        await top.dispose();
      }
    }
  });
  it('uses the last declaration to decide whether a skill is pinned', () => {
    const regular = { source: 'fixture', kind: 'skill' as const, name: 'same', text: 'instructions' };
    const pinned = { ...regular, pinned: true };
    const tool = { name: PO_LOAD_SKILL_TOOL, description: 'Load.' };
    expect(describeSkillTool(tool, [regular, pinned])).toBe('Load.');
    expect(describeSkillTool(tool, [pinned, regular])).toContain('<name>same</name>');
  });

  it('reads each session’s skill independently even when the applied bodies match', async () => {
    const hostScope = await PoServerScope.open('host');
    const platform = createNodePlatform();
    bindGenerationContext(platform.asyncContext);
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
    const workspace = await PoServerScope.open('workspace', hostScope);
    const declaration: LoadedServerPackage['declaration'] = {
      packageName: '@test/skills',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'development', layer: 'default' }],
    };
    const open = async (path: string, read: () => string) => {
      const root = await PoServerScope.open('session', workspace);
      const host = new HeadlessHost(root, {
        contextWorkspace: workspace,
        candidates: [declaration],
        selection: { preset: 'development', activeLayers: [], domains: [] },
        context: (selection) => ({ selection }) as never,
        applyTools: () => undefined,
        applyResources: () => undefined,
      });
      await root.bind(PoHeadlessHost, host);
      const plugin = headlessPlugin(declaration.packageName, (service) => {
        service.registerResource({ kind: 'skill', name: 'guide', description: 'Guide', path, read });
      });
      await root.install([{ declaration, plugin }]);
      host.setAvailableSources([declaration.packageName]);
      await host.select({});
      return host;
    };
    try {
      const first = await open('/one', () => 'same');
      const read = vi.fn(() => 'same');
      const second = await open('/two', read);
      expect(read).toHaveBeenCalled();
      expect(second.appliedResources[0]).not.toBe(first.appliedResources[0]);
      expect(second.appliedResources[0]).toMatchObject({ path: '/two', text: 'same' });
      read.mockReturnValue('changed');
      expect((await second.readResources())[0]?.text).toBe('changed');
      const third = await open('/three', () => 'private');
      expect(third.readSkill('guide')).toBe('private');
      expect(first.readSkill('guide')).toBe('same');
    } finally {
      await hostScope.dispose();
    }
  });
  it('refreshes listing, reads and context across domain, mode and preset selection changes', async () => {
    const hostScope = await PoServerScope.open('host');
    bindGenerationContext(createNodePlatform().asyncContext);
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const root = await PoServerScope.open('session', hostScope);
    const declaration: LoadedServerPackage['declaration'] = {
      packageName: '@test/skills',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [
        { preset: 'development', layer: 'default' },
        { preset: 'writing', layer: 'default' },
      ],
    };
    const selection: PoHeadlessSelection = {
      preset: 'development',
      activeLayers: [],
      domains: ['code'],
      state: { mode: ['plan'] },
    };
    const errors = vi.fn();
    let appliedTools: readonly PoHeadlessTool[] = [];
    const host = new HeadlessHost(root, {
      candidates: [declaration],
      selection,
      context: (current) => ({ selection: current }) as never,
      applyTools: (tools) => {
        appliedTools = tools;
      },
      applyResources: () => undefined,
      onError: errors,
    });
    await root.bind(PoHeadlessHost, host);
    const plugin = headlessPlugin(declaration.packageName, (service) => {
      const register = (name: string, when?: PoHeadlessCondition) =>
        service.registerResource({
          kind: 'skill',
          name,
          description: name,
          path: `/${name}/SKILL.md`,
          when,
          read: () => `${name} body`,
        });
      // A failed read must not shift attribution onto the next resolved skill.
      service.registerResource({
        kind: 'skill',
        name: 'failed',
        when: { domain: 'code' },
        read: () => {
          throw new Error('missing');
        },
      });
      for (const name of [PO_LOAD_SKILL_TOOL, PO_SEARCH_SKILLS_TOOL])
        service.registerTool({
          name,
          description: name,
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        });
      for (let index = 0; index < 15; index++) register(`filler-${index}`);
      register('unrestricted');
      register('unrestricted'); // Duplicate declarations count as one name.
      register('never', { domains: [] });
      register('code-only', { domains: ['code'] });
      register('design-only', { domains: ['design'] });
      register('shared', { domains: ['code', 'design'] });
      register('plan', {
        state: { mode: 'plan' },
        domains: ['code', 'design'],
        attribution: { kind: 'mode', name: 'plan' },
      });
      register('execute', { state: { mode: 'execute' } });
      register('conjunction', { domain: 'code', domains: ['design'], state: { mode: 'execute' } });
      service.registerResource({
        kind: 'skill',
        name: 'major',
        description: 'major',
        read: ({ selection: current }) => `${current.preset} body`,
      });
    });
    await root.install([{ declaration, plugin }]);
    host.setAvailableSources([declaration.packageName]);
    try {
      await host.select({});
      const check = async (present: string[], absent: string[]) => {
        const searchable = host.listSkills().length > 20;
        expect(appliedTools.map((tool) => tool.name)).toEqual(
          searchable
            ? [PO_LOAD_SKILL_TOOL, PO_SEARCH_SKILLS_TOOL]
            : host.listSkills().length === 0
              ? []
              : [PO_LOAD_SKILL_TOOL],
        );
        const listing = describeSkillTool(
          { name: searchable ? PO_SEARCH_SKILLS_TOOL : PO_LOAD_SKILL_TOOL, description: 'Discover.' },
          host.appliedResources,
        );
        const inventory = host.getContextInventory();
        const resources = await host.readResources();
        for (const name of present) {
          expect(listing).toContain(`<name>${name}</name>`);
          expect(host.readSkill(name)).toBe(`${name} body`);
          expect(inventory.skills.map((skill) => skill.name)).toContain(name);
          expect(resources.map((resource) => resource.name)).toContain(name);
        }
        for (const name of absent) {
          expect(listing).not.toContain(`<name>${name}</name>`);
          expect(host.readSkill(name)).toBeUndefined();
          expect(inventory.skills.map((skill) => skill.name)).not.toContain(name);
          expect(resources.map((resource) => resource.name)).not.toContain(name);
        }
      };
      await check(['unrestricted', 'code-only', 'shared', 'plan'], ['never', 'design-only', 'execute', 'conjunction']);
      expect(errors).toHaveBeenCalled();
      const attribution = () =>
        Object.fromEntries(host.getContextInventory().skills.map((skill) => [skill.name, skill.contextAttribution]));
      expect(attribution()).toMatchObject({
        'code-only': { kind: 'domain', name: 'code' },
        shared: { kind: 'shared', name: 'po:shared', label: 'shared' },
        plan: { kind: 'mode', name: 'plan' },
      });
      expect(attribution().unrestricted).toBeUndefined();
      expect(host.listSkills()).toHaveLength(20);
      await host.changeSelection({ axis: 'state', key: 'mode', values: ['plan', 'execute'] });
      await check(['plan', 'execute'], ['never']);
      expect(host.listSkills()).toHaveLength(21);
      const staleSearch = appliedTools.find((tool) => tool.name === PO_SEARCH_SKILLS_TOOL)!;
      await host.changeSelection({ axis: 'state', key: 'mode', values: ['plan'] });
      await check(['plan'], ['execute']);
      await expect(staleSearch.execute('stale', {}, undefined, undefined, host.context)).rejects.toThrow(
        'no longer active',
      );
      await host.changeSelection({ axis: 'domains', domains: ['design'] });
      await check(['unrestricted', 'design-only', 'shared', 'plan'], ['code-only', 'never', 'conjunction']);
      await host.changeSelection({ axis: 'state', key: 'mode', values: ['execute'] });
      await check(['execute', 'shared'], ['plan', 'code-only', 'conjunction']);
      await host.changeSelection({ axis: 'domains', domains: ['code', 'design'] });
      await check(['conjunction', 'code-only', 'design-only'], ['plan', 'never']);
      await host.changeSelection({ axis: 'preset', preset: 'writing' });
      expect(host.readSkill('major')).toBe('writing body');
      expect(host.getContextInventory().skills.find((skill) => skill.name === 'major')?.body).toBe('writing body');
      expect((await host.readResources()).find((resource) => resource.name === 'major')?.text).toBe('writing body');
      await host.changeSelection({ axis: 'domains', domains: [] });
      await check(['unrestricted', 'execute'], ['code-only', 'design-only', 'shared', 'conjunction']);
      await host.changeSelection({ axis: 'preset', preset: 'disabled' });
      await check([], ['unrestricted', 'execute', 'major']);
      await host.changeSelection({ axis: 'preset', preset: 'development' });
      await check(['unrestricted', 'execute'], ['shared', 'plan']);
      expect(host.readSkill('major')).toBe('development body');
    } finally {
      await root.dispose();
    }
  });
});
