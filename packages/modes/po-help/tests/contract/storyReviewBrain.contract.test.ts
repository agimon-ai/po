import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessLifecycleSnapshot,
} from '@agimon-ai/po-core/headless';
import type { PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT } from '@agimon-ai/po-core/review';
import { PoServerScope, type PoServerHostService, type PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import {
  backendGraph,
  brainRelated,
  latentGraph,
  lifecycleGraph,
  skillsGraph,
  unifiedGraph,
} from '../../src/types/brainGraph';

const root = new URL('../../../../../', import.meta.url);
const style = 'layers/dev/po-style-system/src/';
const load = (file: string) => import(new URL(file, root).href);
it('walks from design to Story review, human approval, hooks, scaffolding and shipped guides in three hops', async ({
  onTestFinished,
}) => {
  const source = '@agimon-ai/po-style-system';
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'story-brain-'));
  const hostScope = await PoServerScope.open('host');
  onTestFinished(async () => {
    await hostScope.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  });
  const session = await PoServerScope.open('session', hostScope);
  const platform = createNodePlatform({ homeDirectory: workspaceRoot });
  const mounted = () => ({ mounted: true, dispose() {} });
  for (const [scope, tree] of [
    ['host', hostScope],
    ['session', session],
  ] as const) {
    const host = {
      scope,
      context: { scope, sessionId: 'test', workspaceRoot, cwd: workspaceRoot, homeDirectory: workspaceRoot },
      registerApi: mounted,
      registerChannel: mounted,
      registerMethod: mounted,
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService;
    await tree.serve({ host, platform });
  }
  const scaffold = 'packages/foundations/po-scaffold/src/';
  const { createScaffoldRegistry } = await load(scaffold + 'services/scaffoldRegistry/index.ts');
  const { SCAFFOLD_REGISTRY_CONTRACT } = await load(scaffold + 'schemas/contracts.ts');
  const registry = createScaffoldRegistry();
  await hostScope.bind(SCAFFOLD_REGISTRY_CONTRACT, registry);
  const { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } = await load(
    'packages/foundations/po-review/src/schemas/reviewSettings.ts',
  );
  // Bind provider contracts, not graph nodes. Brain derives the edges from the installed roots and namespace.
  const provide = (provider: string, contract: PoServiceContract<unknown>, value: unknown = {}) =>
    (contract.scope === 'host' ? hostScope : session).bind(contract, value, {
      owner: { kind: 'package', packageName: '@agimon-ai/' + provider, origin: 'po' },
      contracts: [contract],
    });
  const releases = [
    await provide('po-review', PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, { register: () => () => {} }),
    await provide('po-config', PO_REVIEW_CONFIG_CONTRACT),
    await provide('po-review', PO_REVIEW_CONTRACT),
    await provide('po-review', PO_REVIEW_ACTIVITY_CONTRACT, { register: () => ({ dispose() {} }) }),
    await provide('po-approval', PO_APPROVAL_CONTRACT),
  ];
  const { provideBackgroundWorkService } = await load(
    'packages/core/po-session/src/services/backgroundWorkService/index.ts',
  );
  releases.push(await provideBackgroundWorkService(session.service()));
  const codemode = createCodemodeRegistry();
  await session.bind(PO_CODEMODE_CONTRACT, codemode);
  const skills: { name: string; kind: 'skill'; source: string; active: boolean; discoverable: boolean }[] = [];
  type Hook = PoHeadlessLifecycleSnapshot['hooks'][number];
  const hooks: Hook[] = [];
  let admissionListeners = 0;
  await session.bind(PoHeadlessHost, {
    context: {
      selection: {},
      session: {
        onAdmissionReady() {
          admissionListeners += 1;
          return () => {
            admissionListeners -= 1;
          };
        },
      },
    },
    assertActive() {},
    subscribeSelection: () => () => {},
    registerActivity: mounted,
    registerResource(resource: { name: string; kind: 'skill'; when?: unknown }) {
      skills.push({ name: resource.name, kind: resource.kind, source, active: !resource.when, discoverable: true });
      return mounted();
    },
    registerHook(hook: Pick<Hook, 'event' | 'name' | 'description'>) {
      hooks.push({
        ...hook,
        source,
        order: hooks.length,
        stats: { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0, lastDurationMs: null },
      });
      return {
        dispose() {
          hooks.pop();
        },
      };
    },
  } as unknown as PoHeadlessHostService);
  const backend = style + 'extensions/workspaces/sessions/(backend)/';
  const names = ['codemode-how-to-style-system', 'help-how-to-style-system'];
  // Use checkout roots and resources rather than a generated server or a running session.
  const pluginUnderTest = defineEffectServerPlugin({
    name: source,
    host: { contributions: {}, roots: [(await load(style + 'extensions/(backend)/root.server.ts')).default] },
    session: {
      roots: [(await load(backend + 'root.server.ts')).default],
      contributions: {
        resources: await Promise.all(
          names.map(async (name) => (await load(backend + 'resource/' + name + '.server.ts')).default),
        ),
      },
    },
  });
  await hostScope.install([pluginUnderTest]);
  await session.install([pluginUnderTest]);
  const [design] = codemode.entries!();
  expect(design?.name).toBe('design');
  expect(skills.map((s) => s.name)).toEqual(names);
  const { scaffoldLatentOffers } = await load(scaffold + 'services/latentOffers/index.ts');
  const [{ source: set }] = registry.list();
  const templateRoot = new URL(style + '../templates/' + set.id + '/', root);
  expect(await readFile(new URL('scaffold.yaml', templateRoot), 'utf8')).toContain('story.stories.tsx->');
  expect(await readFile(new URL('story.stories.tsx.liquid', templateRoot), 'utf8')).toContain("'mockup'");
  const offers = (): PoLatentOffer[] =>
    scaffoldLatentOffers(
      registry.list().map(({ source: set, owner }: { source: { id: string }; owner: string }) => ({
        ...set,
        owner,
        origin: 'plugin',
        enabled: true,
        templates: [],
      })),
      {},
    );
  const services = [
    'po/review-settings-registry',
    'po/review-config',
    'po/review',
    'po/review-activity',
    'po/approval',
    'po/background-work',
  ];
  const graph = () =>
    unifiedGraph(
      {
        layers: {
          skills: skillsGraph(skills, [], [design]).graph,
          lifecycle: lifecycleGraph({ ready: true, hooks }, []),
          backend: backendGraph(session.service().snapshot()),
        },
        latent: latentGraph(offers()),
        namespaces: [design],
      },
      { fold: false },
    );
  const walk = (id: string) => brainRelated(graph(), id, { depth: 3 }).related.map((item) => item.id);
  const plugin = 'plugin:' + source;
  expect(walk('namespace:design')).toEqual(
    expect.arrayContaining([plugin, 'scaffold:style-system', ...skills.map((s) => 'skill:' + source + '/' + s.name)]),
  );
  expect(admissionListeners).toBe(1);
  expect(hooks.map(({ event, name }) => [event, name])).toEqual(
    expect.arrayContaining([
      ['session_tree', 'story-target-recovery'],
      ['agent_settled', 'story-review-settled'],
    ]),
  );
  const reviewNodes = [
    ...services.map((s) => 'service:' + s),
    ...hooks.map(({ event, order }) => 'hook:' + event + '/' + source + '/' + order),
  ];
  expect(walk(plugin)).toEqual(expect.arrayContaining(reviewNodes));
  expect(walk('namespace:design')).toEqual(expect.arrayContaining(reviewNodes));
  const guide = await readFile(new URL(style + 'prompts/' + design.guide + '/SKILL.md', root), 'utf8');
  for (const member of [
    'review',
    'reviewStatus',
    'reviewPending',
    'reviewDisposition',
    'requestTargetApproval',
    'applyStyleRuleProposal',
  ])
    expect(guide).toContain('design.' + member + '(');
  await session.uninstall([source]);
  await hostScope.uninstall([source]);
  for (const stop of releases) await stop();
  expect(admissionListeners).toBe(0);
  expect(hooks).toHaveLength(0);
  expect(walk('namespace:design').filter((id) => /^(service|hook|scaffold):/.test(id))).toEqual([]);
}, 30000);
