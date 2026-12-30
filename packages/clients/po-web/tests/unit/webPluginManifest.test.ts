import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scanWebPlugins } from '@agimon-ai/po-cli/webBuilder';
import { declaredPluginsOf, orderDeclaredPlugins, pluginBlocksOf } from '@agimon-ai/po-cli/webBuilder';
import { afterEach, describe, expect, it } from 'vitest';

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function pluginPackage(manifest: Record<string, unknown>, entries: string[] = ['web/index.ts']): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-manifest-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  for (const entry of entries) {
    const file = path.join(root, entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  return root;
}

function block(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { scopes: ['session'], pluginId: 'demo', registrationOrder: 1, client: './web/index.ts', ...overrides };
}

const declare = (overrides: Record<string, unknown>, dir = '/a'): ReturnType<typeof declaredPluginsOf> =>
  declaredPluginsOf(dir, { poWeb: block(overrides) }, false);

describe('the poWeb manifest vocabulary', () => {
  it('normalizes one block or an array of blocks', () => {
    expect(pluginBlocksOf({})).toEqual([]);
    expect(pluginBlocksOf({ poWeb: block() })).toHaveLength(1);
    expect(pluginBlocksOf({ poWeb: [block(), block({ pluginId: 'two' })] })).toHaveLength(2);
  });

  it('rejects the malformed shapes a manifest can take', async () => {
    const at = (b: unknown) => declaredPluginsOf('/pkg', { poWeb: b }, false);
    await expect(at('junk')).rejects.toThrow(/must be an object/);
    await expect(at(block({ pluginId: 'Bad Case' }))).rejects.toThrow(/kebab-case/);
    await expect(at(block({ registrationOrder: -1 }))).rejects.toThrow(/non-negative integer/);
    await expect(at(block({ registrationOrder: 1.5 }))).rejects.toThrow(/non-negative integer/);
    await expect(at(block({ client: 'web/index.ts' }))).rejects.toThrow(/package-relative/);
    await expect(at(block({ client: './../escape.ts' }))).rejects.toThrow(/package-relative/);
    await expect(at(block({ client: 42 }))).rejects.toThrow(/must be a path/);
  });
  it('defaults registrationOrder to 1000 and ignores keys it does not know', async () => {
    const [plugin] = await declaredPluginsOf(
      '/pkg',
      {
        poWeb: {
          scopes: ['session'],
          pluginId: 'demo',
          client: './web/index.ts',
          dependencies: ['ghost'],
          extra: true,
        },
      },
      false,
    );
    expect(plugin?.registrationOrder).toBe(1000);
    expect(plugin).not.toHaveProperty('dependencies');
  });

  it('orders by registrationOrder then pluginId and allows ties', async () => {
    const ordered = orderDeclaredPlugins([
      ...(await declare({ pluginId: 'zeta', registrationOrder: 5 }, '/z')),
      ...(await declare({ pluginId: 'alpha', registrationOrder: 5 }, '/a')),
      ...(await declare({ pluginId: 'late' }, '/l')),
      ...(await declare({ pluginId: 'first', registrationOrder: 1 }, '/f')),
      ...(await declaredPluginsOf(
        '/d',
        { poWeb: { scopes: ['session'], pluginId: 'defaulted', client: './web/index.ts' } },
        false,
      )),
    ]);
    expect(ordered.map((plugin) => plugin.pluginId)).toEqual(['first', 'late', 'alpha', 'zeta', 'defaulted']);
  });

  it('keeps distinct package slots with a shared pluginId for mount selection', async () => {
    const notices: string[] = [];
    const ordered = orderDeclaredPlugins(
      [...(await declare({ registrationOrder: 2 }, '/second')), ...(await declare({ registrationOrder: 1 }, '/first'))],
      (message) => notices.push(message),
    );
    expect(ordered.map((plugin) => plugin.packageDir)).toEqual(['/first', '/second']);
    expect(notices).toEqual([]);
  });
  it('deduplicates repeated slots but retains other native package roots', async () => {
    const notices: string[] = [];
    const repeated = await declare({ registrationOrder: 1 }, '/first');
    expect(orderDeclaredPlugins([...repeated, ...repeated], (message) => notices.push(message))).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(
      orderDeclaredPlugins([...repeated, ...repeated, ...(await declare({}, '/second'))], () => {}, 'poNative'),
    ).toHaveLength(2);
  });
});

describe('the manifest scanner', () => {
  it('reads explicit roots, deduplicates them, and validates entry files exist', async () => {
    const host = pluginPackage({ name: 'host' });
    const plugin = pluginPackage({ name: 'p', poWeb: block() });
    const plugins = await scanWebPlugins(host, [plugin, plugin]);
    expect(plugins.map((p) => p.pluginId)).toEqual(['demo']);
    expect(plugins[0]?.isHost).toBe(false);
  });

  it('skips a plugin root with a missing entry, a malformed block, or an unreadable manifest, with a notice', async () => {
    const host = pluginPackage({ name: 'host' });
    const fine = pluginPackage({ name: 'fine', poWeb: block({ pluginId: 'fine' }) });
    const missingClient = pluginPackage({ name: 'p', poWeb: block() }, []);
    const malformed = pluginPackage({ name: 'p', poWeb: block({ pluginId: 'Bad Case' }) });
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'po-broken-'));
    cleanups.push(() => fs.rmSync(broken, { recursive: true, force: true }));
    fs.writeFileSync(path.join(broken, 'package.json'), 'not json');

    const notices: string[] = [];
    const plugins = await scanWebPlugins(host, [missingClient, fine, malformed, broken], (message) =>
      notices.push(message),
    );
    expect(plugins.map((p) => p.pluginId)).toEqual(['fine']);
    expect(notices).toHaveLength(3);
    expect(notices[0]).toMatch(/skipped: .*client\.entry '\.\/web\/index\.ts' does not exist/);
    expect(notices[1]).toMatch(/skipped: .*kebab-case/);
    expect(notices[2]).toMatch(/skipped: .*package\.json is unreadable/);
  });

  it("still throws on the host package's own manifest", async () => {
    const host = pluginPackage({ name: 'host', poWeb: block({ pluginId: 'Bad Case' }) });
    await expect(scanWebPlugins(host, [])).rejects.toThrow(/kebab-case/);
    const hostMissingEntry = pluginPackage({ name: 'host', poWeb: block() }, []);
    await expect(scanWebPlugins(hostMissingEntry, [])).rejects.toThrow(/client\.entry/);
  });
});
