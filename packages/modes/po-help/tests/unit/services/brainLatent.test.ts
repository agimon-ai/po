import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { BrainServicesSnapshot } from '@agimon-ai/po-core/serverPlugin';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { describe, expect, it } from 'vitest';

import { createBrain, createBrainNamespace } from '../../../src/services/brain';
import type { BrainRelated } from '../../../src/services/brain/type';
import { createBrainApi } from '../../../src/services/brainApi';
import { helpLatentOffers } from '../../../src/services/latentCatalog';
import {
  brainRelated,
  latentGraph,
  resolveBrainId,
  unifiedGraph,
  type BrainGraph,
  type BrainNodeView,
} from '../../../src/types/brainGraph';

const snapshot = (): BrainServicesSnapshot => {
  const scope = { id: 's', level: 'session' as const };
  return { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] };
};
const run = (): PoCodemodeRun => ({ sessionId: 'one', signal: new AbortController().signal, onDispose() {} });

/** The Help-off catalog production publishes: po-mode's approvable mode:help plus po-help's own offer. */
const offers: PoLatentOffer[] = [
  {
    id: 'mode:help',
    kind: 'mode',
    label: 'Help',
    description: 'Guidance and self-improvement.',
    source: '@agimon-ai/po-mode',
    active: false,
    approvable: true,
    requestVia: 'modes.enable',
    activationHint: "modes.enable({ id: 'help', reason })",
  },
  {
    id: 'domain:blog-writing',
    kind: 'domain',
    label: 'blog-writing',
    description: 'Blog writing domain.',
    source: '@agimon-ai/po-domain',
    active: false,
  },
  {
    id: 'scaffold:plugin',
    kind: 'settled-artifact',
    label: 'plugin',
    description: 'Plugin scaffold.',
    source: '@agimon-ai/po-scaffold',
    active: true,
  },
  ...helpLatentOffers(false),
];

type Members = {
  related(input: { id: string }): Promise<BrainRelated>;
  graph(input?: { kind?: string }): Promise<{ kind: string } & BrainGraph>;
  node(input: { id: string; kind?: string }): Promise<BrainNodeView[]>;
};
const members = (latent?: () => Promise<readonly PoLatentOffer[]>) =>
  createBrainNamespace({
    sessionId: 'one',
    service: createBrain({ scope: { snapshot } }),
    assertActive() {},
    ...(latent ? { latent } : {}),
  }).bind(run()) as unknown as Members;

describe('brain latent layer', () => {
  it('links offers with unlocks and activated-by', () => {
    const graph = latentGraph(offers);
    const link = (source: string, target: string) =>
      graph.links.find((entry) => entry.source === source && entry.target === target);
    expect(link('namespace:selfImprove', 'mode:help')?.kinds).toEqual(['activated-by']);
    expect(link('mode:help', 'namespace:modes')).toEqual({
      source: 'mode:help',
      target: 'namespace:modes',
      kinds: ['activated-by'],
      evidence: ['modes.enable'],
    });
    expect(graph.nodes.find((node) => node.id === 'mode:help')).toMatchObject({
      role: 'mode',
      active: false,
      approvable: true,
      requestVia: 'modes.enable',
      activationHint: "modes.enable({ id: 'help', reason })",
    });
    expect(latentGraph([{ ...offers[0]!, approvable: false }]).links).toEqual([]);
    const unlocking = latentGraph([{ ...offers[1]!, unlocks: ['blog'] }]);
    expect(unlocking.links).toEqual([{ source: 'domain:blog-writing', target: 'namespace:blog', kinds: ['unlocks'] }]);
  });

  it('resolves friendly ids and walks the 3-step Help-off path', () => {
    const graph = unifiedGraph({ layers: {}, latent: latentGraph(offers) });
    expect(graph.layerStatus.latent).toBe('included');
    expect(resolveBrainId(graph, 'help').ids).toEqual(['mode:help']);
    expect(resolveBrainId(graph, 'mode:help').ids).toEqual(['mode:help']);
    expect(resolveBrainId(graph, 'selfImprove').ids).toEqual(['namespace:selfImprove']);
    expect(resolveBrainId(graph, 'blog-writing').ids).toEqual(['domain:blog-writing']);
    expect(resolveBrainId(graph, 'scaffold:plugin').ids).toEqual(['scaffold:plugin']);
    const walk = brainRelated(graph, 'namespace:selfImprove', { depth: 3 });
    expect(walk.related.find((node) => node.id === 'namespace:modes')?.path).toEqual([
      'namespace:selfImprove',
      'mode:help',
      'namespace:modes',
    ]);
  });

  it('serves latent nodes through brain.graph, brain.node and brain.related', async () => {
    const brain = members(async () => offers);
    const latent = await brain.graph({ kind: 'latent' });
    expect(latent.kind).toBe('latent');
    expect(latent).toEqual({ kind: 'latent', ...latentGraph(offers) });
    expect((await brain.graph({ kind: 'all' })).nodes.map((node) => node.id)).toContain('mode:help');
    const views = await brain.node({ id: 'help' });
    expect(views.map((view) => view.kind)).toEqual(['latent']);
    expect(views[0]!.links.map((entry) => entry.node.id).sort()).toEqual(['namespace:modes', 'namespace:selfImprove']);
    const related = await brain.related({ id: 'selfImprove' });
    expect(related.start?.id).toBe('namespace:selfImprove');
    expect(related.related.map((node) => node.id)).toEqual(expect.arrayContaining(['mode:help', 'namespace:modes']));
    const miss = await brain.related({ id: 'blog' });
    expect(miss.notFound).toBe(true);
    expect(miss.latent?.map((node) => node.id)).toEqual(['domain:blog-writing']);
    await expect(members().graph({ kind: 'latent' })).resolves.toEqual({ kind: 'latent', nodes: [], links: [] });
    await expect(brain.graph({ kind: 'nope' })).rejects.toThrow('latent');
  });

  it('serves /latent, /health and /proposals read-only at session scope', async () => {
    const service = createBrain({ scope: { snapshot } });
    const api = createBrainApi(service, undefined, undefined, undefined, undefined, undefined, undefined, {
      latent: async () => offers,
      store: () => undefined,
    });
    const mounted = mountPackageApi(api, { scope: 'session', sessionId: 's', cwd: '/repo' });
    const latent = await mounted.fetch(`${mounted.mountPath}/latent`);
    expect(latent.headers.get('cache-control')).toBe('no-store');
    expect(await latent.json()).toEqual(await members(async () => offers).graph({ kind: 'latent' }));
    const health = await mounted.fetch(`${mounted.mountPath}/health`);
    expect(await health.json()).toEqual({
      skills: { revision: null, ready: false, diagnostics: expect.any(Array) },
      latent: { available: true, sources: 4, offers: offers.length },
      store: { available: false },
    });
    expect((await mounted.fetch(`${mounted.mountPath}/proposals`)).status).toBe(503);
    expect((await mounted.fetch(`${mounted.mountPath}/latent`, { method: 'POST' })).status).toBe(405);
    const workspace = mountPackageApi(api, { scope: 'workspace', cwd: '/repo' });
    expect((await workspace.fetch(`${workspace.mountPath}/latent`)).status).toBe(404);
  });

  it('answers proposals with the code-mode read and validates limit', async () => {
    const store = { list: async () => [] } as never;
    const api = createBrainApi(
      createBrain({ scope: { snapshot } }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        store: () => store,
      },
    );
    const mounted = mountPackageApi(api, { scope: 'session', sessionId: 's', cwd: '/repo' });
    expect(await (await mounted.fetch(`${mounted.mountPath}/proposals?limit=5`)).json()).toEqual({ proposals: [] });
    expect((await mounted.fetch(`${mounted.mountPath}/proposals?limit=0`)).status).toBe(400);
    expect((await mounted.fetch(`${mounted.mountPath}/latent`)).status).toBe(404);
  });
});
