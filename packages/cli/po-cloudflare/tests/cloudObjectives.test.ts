import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

vi.mock('virtual:po-server-packages', async () => {
  // The Worker build writes the SQLite half of the package's own manifest.
  const { default: manifest } = await import('../../../foundations/po-intelligence/package.json');
  const { namespaces, models, dialects } = manifest.poServer.migrations;
  return {
    default: {
      '@agimon-ai/po-db': () => import('@agimon-ai/po-db/extensions/server'),
      '@agimon-ai/po-network': () => import('@agimon-ai/po-network/extensions/server'),
      '@agimon-ai/po-intelligence': Object.assign(() => import('@agimon-ai/po-intelligence/extensions/server'), {
        migrations: {
          version: 2,
          namespaces: namespaces.map(({ prefix }) => ({ prefix, dialects: ['sqlite'] })),
          models,
          dialects: { sqlite: dialects.sqlite },
        },
        loadMigrations: () => import('@agimon-ai/po-intelligence/extensions/migrations.sqlite'),
        loadModels: () => import('@agimon-ai/po-intelligence/extensions/models.sqlite'),
      }),
    },
    contentRevisions: {},
    localePacks: {},
    packageLocales: {},
  };
});

const { loadEdgePackages } = await import('../src/composition/serverPackages');

// Po Cloud has no org chart yet. The page asks the owner host, and every session has a host of its own.
it.each(['owner', 'host'] as const)('serves objectives without org chart positions on the %s', async (target) => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cloud-objectives-'));
  const onNotice = vi.fn();
  const hub = createHeadlessHub({
    platform: createNodePlatform({ homeDirectory }),
    manager: createHeadlessSessionManager(),
  });
  try {
    const scope = await hub.sessionParentScope(undefined);
    await hub.serveScope(
      { scope: 'host', environment: {}, homeDirectory, onNotice },
      await loadEdgePackages(target, onNotice),
    );
    const headers = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
    for (const [route, expected] of Object.entries({
      views: { views: [], positions: [] },
      decisions: { decisions: [], positions: [] },
      overview: { alerts: [], reports: [], positions: [] },
    })) {
      const reply = await hub.requestApi(
        { scope: 'host' },
        'objectives',
        new Request('https://test/' + route, { headers }),
      );
      expect(reply.status, JSON.stringify(onNotice.mock.calls)).toBe(200);
      expect(await reply.json()).toEqual(expected);
    }
    expect(scope.resolve(PO_POSITIONS_CONTRACT)).toBeUndefined();
  } finally {
    await hub.close();
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
