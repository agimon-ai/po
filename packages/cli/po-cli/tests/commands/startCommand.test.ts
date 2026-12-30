import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runStart, type StartDependencies } from '../../src/cli/commands/start';

const HOME = '/home/person';

function setup(
  state: {
    configured?: boolean;
    prepared?: boolean | boolean[];
    autoSync?: boolean;
    sync?: number;
    init?: number;
  } = {},
) {
  const steps: string[] = [];
  const text: string[] = [];
  const prepared = Array.isArray(state.prepared) ? [...state.prepared] : undefined;
  const step = (name: string, code: number) => vi.fn(async () => (steps.push(name), code));
  const dependencies: StartDependencies = {
    homeDirectory: HOME,
    environment: {},
    output: { write: (chunk) => text.push(chunk) > 0 },
    configured: vi.fn(async () => state.configured ?? false),
    prepared: vi.fn(async () => prepared?.shift() ?? state.prepared === true),
    autoSync: vi.fn(async () => state.autoSync ?? true),
    init: step('init', state.init ?? 0),
    sync: step('sync', state.sync ?? 0),
    web: step('web', 0),
  };
  return { dependencies, steps, text: () => text.join('') };
}

describe('bare po', () => {
  it('sets up, syncs and opens the web console on a first run, naming each step', async () => {
    const run = setup();
    await expect(runStart(['--port', '4000'], run.dependencies)).resolves.toBe(0);
    expect(run.steps).toEqual(['init', 'sync', 'web']);
    expect(run.dependencies.configured).toHaveBeenCalledWith(path.join(HOME, '.po'));
    expect(run.dependencies.web).toHaveBeenCalledWith(['--port', '4000']);
    const text = run.text();
    expect(text).toContain('po init (');
    expect(text).toContain('po sync (');
    expect(text.indexOf('Step 1 of 3')).toBeLessThan(text.indexOf('Step 2 of 3'));
    expect(text.indexOf('Step 2 of 3')).toBeLessThan(text.indexOf('Step 3 of 3'));
  });

  it('opens the web console at once, without output, when a synced build exists', async () => {
    const run = setup({ configured: true, prepared: true });
    await runStart([], run.dependencies);
    expect(run.steps).toEqual(['web']);
    expect(run.text()).toBe('');
  });

  it('keeps existing configuration and only syncs when nothing is built yet', async () => {
    const run = setup({ configured: true });
    await runStart([], run.dependencies);
    expect(run.steps).toEqual(['sync', 'web']);
  });

  it('stops with the exit code when setup fails or sync leaves nothing to serve', async () => {
    const init = setup({ init: 2 });
    await expect(runStart([], init.dependencies)).resolves.toBe(2);
    expect(init.steps).toEqual(['init']);
    const sync = setup({ configured: true, sync: 1 });
    await expect(runStart([], sync.dependencies)).resolves.toBe(1);
    expect(sync.steps).toEqual(['sync']);
    expect(sync.text()).toContain('could not prepare the web console');
  });

  it('still starts when sync finished partly, or another sync is preparing the same build', async () => {
    const partial = setup({ configured: true, prepared: [false, true], sync: 1 });
    await expect(runStart([], partial.dependencies)).resolves.toBe(0);
    expect(partial.steps).toEqual(['sync', 'web']);
    const busy = setup({ configured: true, sync: 75 });
    await expect(runStart([], busy.dependencies)).resolves.toBe(0);
    expect(busy.text()).toContain('Another Po sync is running');
  });

  it('does not sync when automatic sync is off, and says so', async () => {
    const run = setup({ configured: true, autoSync: false });
    await runStart([], run.dependencies);
    expect(run.steps).toEqual(['web']);
    expect(run.text()).toContain('PO_AUTO_SYNC=0');
  });

  it.each([['--headless-url', 'http://127.0.0.1:9'], ['--headless-token=secret']])(
    'needs no local setup to attach to a running server (%s)',
    async (...args) => {
      const run = setup();
      await runStart(args, run.dependencies);
      expect(run.steps).toEqual(['web']);
    },
  );
});
