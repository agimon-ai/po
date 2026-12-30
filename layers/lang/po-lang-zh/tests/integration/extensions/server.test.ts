import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { createPoServerHost, PoServerScope, type PoServerScopeHost } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

/** A session scope with a fake agent host that records every registration. */
async function fixture() {
  const packageResource = {
    path: (_moduleUrl: string | URL, file: string) => fileURLToPath(new URL(`../../../${file}`, import.meta.url)),
    read: (_moduleUrl: string | URL, file: string) =>
      readFile(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), 'utf8'),
  };
  const asyncContext = {
    bind: <T extends (...args: never[]) => unknown>(fn: T) => AsyncLocalStorage.bind(fn),
    create<T>() {
      const storage = new AsyncLocalStorage<T>();
      return { run: <R>(value: T, fn: () => R) => storage.run(value, fn), current: () => storage.getStore() };
    },
  };
  const hostScope = await PoServerScope.open('host');
  await hostScope.serve({
    host: createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice: vi.fn() } }),
    platform: {
      asyncContext,
      packageResource,
      env: () => ({ cleanup: () => undefined }),
    } as unknown as PoServerScopeHost['platform'],
  });
  const scope = await PoServerScope.open('session', hostScope);
  const resources: PoHeadlessResource[] = [];
  const dispose = vi.fn();
  const count = { registered: 0 };
  const registration = () => (count.registered++, { mounted: true, dispose });
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment: {} },
    registerCommand: registration,
    registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
    registerTool: registration,
    registerToolRestriction: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService);
  return { hostScope, scope, resources, dispose, count };
}

it('composes the routed contributions and releases every registration once', async () => {
  const { hostScope, scope, resources, dispose, count } = await fixture();
  try {
    await expect(scope.install([serverPlugin])).resolves.toEqual([serverPlugin.name]);
    const execution = { cwd: '/repo' } as unknown as PoHeadlessExecutionContext;
    const guide = resources.find((resource) => resource.name === 'help-how-to-lang-zh');
    expect(guide).toMatchObject({
      kind: 'skill',
      path: expect.stringContaining('src/prompts/help-how-to-lang-zh/SKILL.md'),
    });
    expect(await guide!.read!(execution)).toContain('@agimon-ai/po-lang-zh');
    await scope.uninstall([serverPlugin.name]);
    await scope.uninstall([serverPlugin.name]);
    expect(count.registered).toBeGreaterThan(0);
    expect(dispose).toHaveBeenCalledTimes(count.registered);
  } finally {
    await scope.dispose();
    await hostScope.dispose();
  }
});
