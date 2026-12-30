import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterEach, describe, expect, it } from 'vitest';

import { defineHostConfig } from '../../src/services/hostConfig';
import {
  diDriverGatePlugin,
  mayImportHostDriver,
  poHostPlugin,
  renderHostEntry,
} from '../../src/services/rolldownHost';
import { RESOLVED_VIRTUAL_HOST_ENTRY, VIRTUAL_HOST_ENTRY } from '../../src/services/rolldownHost/type';
import { poExtension } from '../../src/services/tsdownPreset';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A file at `relative` inside a fresh package rooted at `packagePath` under a temp workspace. */
function fileIn(packagePath: string, relative: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-gate-'));
  roots.push(root);
  const packageDir = path.join(root, packagePath);
  fs.mkdirSync(path.dirname(path.join(packageDir, relative)), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), '{}');
  const file = path.join(packageDir, relative);
  fs.writeFileSync(file, '');
  return file;
}

describe('virtual:po-host-entry', () => {
  it('composes the Node base, overrides, transport and a Protocol override in precedence order', () => {
    const code = renderHostEntry({ target: 'node', overrides: { Sqlite: './sqlite.ts', Protocol: './protocol.ts' } });
    expect(code).toContain('import { createNodePlatformBaseLayer } from "@agimon-ai/po-host-node";');
    expect(code).toContain('import { Live as override0 } from "./sqlite.ts";');
    const order = [
      'Layer.mergeAll(override0)',
      'Layer.provideMerge(PoTransportLive',
      'Layer.provideMerge(protocolOverride',
    ];
    const positions = order.map((part) => code.indexOf(part));
    expect(positions.every((position, index) => position > (positions[index - 1] ?? -1))).toBe(true);
    expect(code).toContain('ManagedRuntime.make(');
  });

  it('omits the transport entirely when transport is false', () => {
    const code = renderHostEntry({ target: 'node', transport: false });
    expect(code).not.toContain('PoTransportLive');
    expect(code).not.toContain('@agimon-ai/po-transport');
  });

  it('builds a Cloudflare runtime per activation from the given platform module', () => {
    const code = renderHostEntry({ target: 'cloudflare', platformModule: './platform.ts' });
    expect(code).toContain('import { CloudflarePlatformLive } from "./platform.ts";');
    expect(code).toContain('export const HostPlatformLive = (options) => compose(CloudflarePlatformLive(options));');
    expect(code).not.toContain('createNodePlatformBaseLayer');
  });

  it('refuses options that cannot compose a platform', () => {
    expect(() => poHostPlugin({ target: 'cloudflare' })).toThrow('platformModule');
    expect(() => poHostPlugin({ target: 'node', transport: false, overrides: { Protocol: './p.ts' } })).toThrow(
      'transport: false',
    );
    expect(() => defineHostConfig({ target: 'node', entry: '' })).toThrow('entry');
    expect(() => defineHostConfig({ target: 'deno' as never, entry: 'src/main.ts' })).toThrow('Unknown host target');
  });

  it('resolves generated bare imports from the consumer file, never from the virtual id', async () => {
    const plugin = poHostPlugin({ target: 'node' });
    const resolveId = plugin.resolveId as (this: unknown, source: string, importer?: string) => Promise<unknown>;
    const calls: unknown[][] = [];
    const context = {
      resolve: async (...args: unknown[]) => {
        calls.push(args);
        return { id: `/resolved/${String(args[0])}` };
      },
    };
    expect(await resolveId.call(context, VIRTUAL_HOST_ENTRY, '/consumer/src/main.ts')).toBe(
      RESOLVED_VIRTUAL_HOST_ENTRY,
    );
    expect(await resolveId.call(context, 'effect', RESOLVED_VIRTUAL_HOST_ENTRY)).toEqual({ id: '/resolved/effect' });
    expect(calls).toEqual([['effect', '/consumer/src/main.ts', { skipSelf: true }]]);
  });
});

describe('diDriverGatePlugin', () => {
  it('allows host and CLI packages and bin, testing and test files', () => {
    expect(mayImportHostDriver(fileIn('packages/hosts/po-host-cf', 'src/index.ts'))).toBe(true);
    expect(mayImportHostDriver(fileIn('packages/cli/po-cli', 'src/builders/server/runtime.ts'))).toBe(false);
    expect(mayImportHostDriver(fileIn('packages/cli/po-cli', 'src/bin/hostBootstrap.ts'))).toBe(true);
    expect(mayImportHostDriver(fileIn('packages/modes/po-team', 'src/bin/cli.ts'))).toBe(true);
    expect(mayImportHostDriver(fileIn('packages/modes/po-team', 'src/testing/index.ts'))).toBe(true);
    expect(mayImportHostDriver(fileIn('packages/modes/po-team', 'tests/unit/a.test.ts'))).toBe(true);
  });

  it('refuses a service file, even one whose name mentions testing', () => {
    expect(mayImportHostDriver(fileIn('packages/modes/po-team', 'src/services/testingTools/index.ts'))).toBe(false);
    expect(mayImportHostDriver(fileIn('packages/modes/po-team', 'src/services/store/index.ts'))).toBe(false);
  });

  it('fails the build with the importer chain', () => {
    const importer = fileIn('packages/modes/po-team', 'src/services/store/index.ts');
    const plugin = diDriverGatePlugin();
    const resolveId = plugin.resolveId as (this: unknown, source: string, importer?: string) => unknown;
    const context = {
      getModuleInfo: (id: string) =>
        id === importer ? { importers: ['/repo/src/exports/index.ts'] } : { importers: [] },
    };
    expect(() => resolveId.call(context, '@agimon-ai/po-host-node', importer)).toThrow(
      /host driver[\s\S]*imported by .*store\/index\.ts[\s\S]*imported by \/repo\/src\/exports\/index\.ts/,
    );
    expect(resolveId.call(context, '@agimon-ai/po-core', importer)).toBeUndefined();
    expect(resolveId.call(context, '@agimon-ai/po-host-node', RESOLVED_VIRTUAL_HOST_ENTRY)).toBeUndefined();
  });
});

describe.each(['web', 'mcp-ui', 'native'] as const)('%s extension build', (target) => {
  it.each(['node:fs', 'fs', '@agimon-ai/po-host-node'])('rejects %s before externalization', async (id) => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-gate-'));
    roots.push(packageDir);
    fs.writeFileSync(path.join(packageDir, 'package.json'), '{"name":"demo","type":"module"}');
    if (target === 'mcp-ui') {
      const routeDir = path.join(packageDir, 'src/extensions/workspaces/sessions');
      const backend = path.join(routeDir, '(backend)/tool/read.mcp.ts');
      const widget = path.join(routeDir, '(frontend)/tool/read.mcp.tsx');
      fs.mkdirSync(path.dirname(backend), { recursive: true });
      fs.mkdirSync(path.dirname(widget), { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'tsconfig.mcp.json'), '{}');
      fs.writeFileSync(backend, 'export default { name: "read" };');
      fs.writeFileSync(widget, `import dep from '${id}'; export default function Widget() { return dep; }`);
    } else {
      const file = path.join(packageDir, `src/extensions/(frontend)/fill/Frame.composer-region.${target}.tsx`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(path.join(packageDir, `tsconfig.${target}.json`), '{}');
      fs.writeFileSync(file, `import dep from '${id}'; export default { dep };`);
    }
    const configs = [poExtension({ packageDir, ...(target === 'mcp-ui' ? { target: 'mcp' } : {}) })].flat();
    const expectedPlatform = target === 'native' ? 'neutral' : 'browser';
    const config = configs.find((item) => item.platform === expectedPlatform);
    expect(config?.platform).toBe(expectedPlatform);
    expect(config?.plugins.map((plugin) => plugin.name)).toContain('po-di-driver-gate');
    await expect(build({ ...config, cwd: packageDir, config: false, logLevel: 'silent' })).rejects.toThrow(
      id.startsWith('@') ? `Host driver '${id}'` : `Node builtin '${id}'`,
    );
  });
});
