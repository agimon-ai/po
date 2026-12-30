import { EventEmitter } from 'node:events';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PoWebDependencies, runPoWeb } from '../../src/cli/commands/web';

const MANIFEST_PATH = '/install/node_modules/@agimon-ai/po-web/package.json';

function fakeChild() {
  return Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
}

function dependencies(overrides: Partial<PoWebDependencies> = {}): PoWebDependencies & {
  signals: EventEmitter;
  error: { write: ReturnType<typeof vi.fn> };
} {
  return {
    resolve: vi.fn(() => MANIFEST_PATH),
    readManifest: vi.fn(() => ({ bin: { 'po-web': './dist/bin/serve.mjs' } })),
    spawn: vi.fn(() => fakeChild()),
    signals: new EventEmitter(),
    error: { write: vi.fn() },
    ...overrides,
  } as never;
}

beforeEach(() => {
  vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
  vi.stubEnv('PO_WEB_PACKAGE_ROOT', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('bare po runs po-web', () => {
  it('resolves the po-web bin, spawns it with the arguments, forwards signals, and returns its exit code', async () => {
    const child = fakeChild();
    const deps = dependencies({ spawn: vi.fn(() => child) });

    const running = runPoWeb(['--port', '4000'], deps);
    expect(deps.resolve).toHaveBeenCalledWith('@agimon-ai/po-web/package.json');
    expect(deps.spawn).toHaveBeenCalledWith(process.execPath, [
      path.resolve(path.dirname(MANIFEST_PATH), 'dist/bin/serve.mjs'),
      '--port',
      '4000',
    ]);

    deps.signals.emit('SIGINT');
    deps.signals.emit('SIGTERM');
    expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGINT');
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGTERM');

    child.emit('exit', 3, null);
    await expect(running).resolves.toBe(3);
    expect(deps.signals.listenerCount('SIGINT')).toBe(0);
    expect(deps.signals.listenerCount('SIGTERM')).toBe(0);
    expect(deps.error.write).not.toHaveBeenCalled();
  });

  it('prints install guidance and fails when po-web cannot be resolved', async () => {
    const deps = dependencies({
      resolve: vi.fn(() => {
        throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' });
      }),
    });

    await expect(runPoWeb([], deps)).resolves.toBe(1);
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(deps.error.write.mock.calls.join('')).toContain('npm install -g @agimon-ai/po\n');
  });

  it.each([null, 'invalid', { bin: null }, { bin: {} }, { bin: { 'po-web': 42 } }])(
    'refuses a manifest without a usable executable: %j',
    async (manifest) => {
      const deps = dependencies({ readManifest: () => manifest });
      await expect(runPoWeb([], deps)).resolves.toBe(1);
      expect(deps.spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGKILL', 128],
    [null, 128],
  ])('returns the process exit status for signal %s', async (signal, status) => {
    const child = fakeChild();
    const deps = dependencies({ spawn: () => child, readManifest: () => ({ bin: './dist/bin/serve.mjs' }) });
    const running = runPoWeb([], deps);
    expect(deps.signals.listenerCount('SIGINT')).toBe(1);
    child.emit('exit', null, signal);
    await expect(running).resolves.toBe(status);
    expect(deps.signals.listenerCount('SIGINT')).toBe(0);
  });
});

describe('po named environments delegate defaults to the web parser', () => {
  async function spawnedArgs(args: string[]): Promise<string[]> {
    const child = fakeChild();
    const deps = dependencies({ spawn: vi.fn(() => child) });
    const running = runPoWeb(args, deps);
    child.emit('exit', 0, null);
    await running;
    return (deps.spawn as ReturnType<typeof vi.fn>).mock.calls[0]?.[1].slice(1);
  }

  it('uses the checkout web manifest instead of the installed package', async () => {
    vi.stubEnv('PO_CHECKOUT_PACKAGES', '{}');
    vi.stubEnv('PO_WEB_PACKAGE_ROOT', '/checkout/packages/clients/po-web');
    const child = fakeChild();
    const deps = dependencies({ spawn: vi.fn(() => child) });
    const running = runPoWeb([], deps);
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.readManifest).toHaveBeenCalledWith('/checkout/packages/clients/po-web/package.json');
    expect(deps.spawn).toHaveBeenCalledWith(process.execPath, ['/checkout/packages/clients/po-web/dist/bin/serve.mjs']);
    child.emit('exit', 0, null);
    await expect(running).resolves.toBe(0);
  });

  it('does not inject duplicate test ports', async () => {
    vi.stubEnv('PO_CHECKOUT_PACKAGES', '{}');
    await expect(spawnedArgs([])).resolves.toEqual([]);
  });

  it("keeps the caller's ports", async () => {
    vi.stubEnv('PO_CHECKOUT_PACKAGES', '{}');
    await expect(spawnedArgs(['--port=4000', '--headless-url', 'http://127.0.0.1:9000'])).resolves.toEqual([
      '--port=4000',
      '--headless-url',
      'http://127.0.0.1:9000',
    ]);
  });

  it('adds nothing outside test mode', async () => {
    vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
    await expect(spawnedArgs([])).resolves.toEqual([]);
  });
});
