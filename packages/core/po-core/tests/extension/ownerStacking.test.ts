import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import type { PoApi, PoApiContext } from '../../src/schemas/packageApi';
import { createPoPluginRegistry, definePoPluginMethod } from '../../src/schemas/pluginProtocol';
import { createPoServerHost } from '../../src/services/serverHost';
import { newestGenerations, type Owned } from '../../src/systems/main/adapters/headlessHostSupport';

// Step 3: owner-aware stacking across surface tables, so a package's next generation registers beside the
// previous one and takes over without a gap.

const context: PoApiContext = { scope: 'session', sessionId: 's', cwd: '/repo', onNotice: vi.fn() };

const api = (basePath: string, body: string): PoApi => ({
  basePath,
  start: () => ({ fetch: async () => new Response(body), close: () => undefined }),
});

describe('server host owner-aware stacking', () => {
  it('serves the newest generation of the same package and falls back when it ends first', async () => {
    const host = createPoServerHost({ scope: 'session', context });
    const v1 = host.registerApi(api('a', 'v1'), 'pkg');
    const v2 = host.registerApi(api('a', 'v2'), 'pkg');
    expect(v1.mounted && v2.mounted).toBe(true);
    expect(await (await host.handlerFor('a')!.fetch(new Request('http://x/'))).text()).toBe('v2');
    expect(host.mounted()).toEqual(['a']);
    v2.dispose();
    expect(await (await host.handlerFor('a')!.fetch(new Request('http://x/'))).text()).toBe('v1');
    v1.dispose();
    expect(host.handlerFor('a')).toBeUndefined();
  });

  it('keeps the newest generation when the older one ends first', async () => {
    const host = createPoServerHost({ scope: 'session', context });
    const v1 = host.registerApi(api('a', 'v1'), 'pkg');
    host.registerApi(api('a', 'v2'), 'pkg');
    v1.dispose();
    expect(await (await host.handlerFor('a')!.fetch(new Request('http://x/'))).text()).toBe('v2');
  });

  it('still refuses another package and owner-less registrations', () => {
    const host = createPoServerHost({ scope: 'session', context });
    host.registerApi(api('a', 'v1'), 'pkg');
    expect(host.registerApi(api('a', 'x'), 'other').mounted).toBe(false);
    expect(host.registerApi(api('a', 'x')).mounted).toBe(false);
    host.registerApi(api('b', 'host'));
    expect(host.registerApi(api('b', 'again')).mounted).toBe(false);
  });
});

describe('plugin registry owner-aware stacking', () => {
  const method = definePoPluginMethod({
    service: 'svc',
    method: 'm',
    scope: 'session',
    direction: 'client-to-server',
    input: Type.Object({}),
    output: Type.String(),
  });
  const mount = { scope: 'session' as const, sessionId: 's' };
  const call = { mount, service: 'svc', method: 'm', input: {} };

  it('dispatches to the newest generation and restores the previous one when it ends', async () => {
    const registry = createPoPluginRegistry();
    registry.register(mount, method, () => 'v1', 'pkg');
    const v2 = registry.register(mount, method, () => 'v2', 'pkg');
    expect(await registry.invoke(call, 'client-to-server')).toBe('v2');
    v2();
    expect(await registry.invoke(call, 'client-to-server')).toBe('v1');
  });

  it('refuses a duplicate from another owner or without an owner', () => {
    const registry = createPoPluginRegistry();
    registry.register(mount, method, () => 'v1', 'pkg');
    expect(() => registry.register(mount, method, () => 'x', 'other')).toThrow(/already mounted/);
    expect(() => registry.register(mount, method, () => 'x')).toThrow(/already mounted/);
  });
});

describe('headless newest generations', () => {
  it('keeps only the newest live generation of each package', () => {
    const entries: Owned<string>[] = [
      { source: 'a', value: 'a1', generation: 1 },
      { source: 'b', value: 'b1', generation: 2 },
      { source: 'a', value: 'a3', generation: 3 },
      { source: 'c', value: 'c' },
    ];
    expect(newestGenerations(entries).map(({ value }) => value)).toEqual(['b1', 'a3', 'c']);
  });
});
