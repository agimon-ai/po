import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { webPlugin } from '../../src/exports/webClient';

// Only the host may initialise the session workspace resolver. The core barrel
// bundles a second, empty sessionsStore when imported by a web template.
vi.mock('@agimon-ai/po-web-dashboard/core', () => {
  throw new Error('Outback must use the host dashboard exports');
});

describe('Outback web package', () => {
  it('publishes the generated web entry only', () => {
    const manifest: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const client = './dist/extensions/web.mjs';
    expect(manifest).not.toHaveProperty('poNative');
    expect(manifest).toMatchObject({
      name: webPlugin.packageName,
      exports: { './extensions/web': { import: client } },
      poWeb: { pluginId: webPlugin.id, client, scopes: ['host', 'workspace', 'session'] },
    });
  });

  it.each(['host', 'workspace', 'session'] as const)('routes the v3 template at %s scope', (scope) => {
    expect(webPlugin[scope]?.templates).toMatchObject([
      {
        id: 'po-template-3d',
        contractVersion: 3,
        label: 'Outback',
        graphics: 'webgl2-v1',
        app: expect.any(Function),
        preview: expect.any(Function),
      },
    ]);
  });

  it('registers the session help guide', () => {
    expect(webPlugin.session?.fills).toMatchObject([{ slot: 'help.guides', id: 'Studio3dtemplate', order: 410 }]);
  });
});
