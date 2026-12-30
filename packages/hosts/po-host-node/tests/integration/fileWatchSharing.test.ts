import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { expect, it, vi } from 'vitest';

import { NodeExecutionEnv } from '../../src/services/envNode';
import { createNodePhysicalWatchRegistry } from '../../src/services/nodeDirectoryWatch';

it('shares directory coverage across environments and the CLI stream, not across hosts', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'po-shared-watch-')));
  const registry = createNodePhysicalWatchRegistry();
  const other = createNodePhysicalWatchRegistry();
  const controller = new AbortController();
  const options = { cwd, watch: { registry } };
  const first = vi.fn();
  const second = vi.fn();
  const context = BACKGROUND_CONTEXT;
  const target = [{ path: cwd }];
  try {
    const a = await new NodeExecutionEnv(options).watch(target, first, context);
    if (!a.ok) throw a.error;
    const initial = registry.stats();
    expect(initial.opens).toBeGreaterThan(0);
    const b = await new NodeExecutionEnv(options).watch(target, second, context);
    if (!b.ok) throw b.error;
    const stream = registry.directoryWatch(cwd, { signal: controller.signal })[Symbol.asyncIterator]();
    const event = stream.next();
    await vi.waitFor(() => expect(registry.stats().logicalSubscriptions).toBe(2 * initial.logicalSubscriptions + 1));
    expect(registry.stats().opens).toBe(initial.opens);
    const isolated = await other.acquire({ path: cwd, recursive: false }, { onEvent: vi.fn(), onError: vi.fn() });
    expect(other.stats().opens).toBe(1);
    isolated.release();
    await other.shutdown();
    await a.value.stop(context);
    first.mockClear();
    await writeFile(join(cwd, 'new.txt'), 'data');
    expect((await event).done).toBe(false);
    await stream.return?.();
    await vi.waitFor(() => expect(second).toHaveBeenCalled(), { timeout: 3000 });
    expect(first).not.toHaveBeenCalled();
    await b.value.stop(context);
    expect(registry.stats().logicalSubscriptions).toBe(0);
  } finally {
    controller.abort();
    await Promise.all([registry.shutdown(), other.shutdown()]);
    await rm(cwd, { force: true, recursive: true });
  }
  const final = registry.stats();
  expect(final.acknowledgedCloses).toBe(final.opens);
  expect(final).toMatchObject({ physicalIdle: 0, physicalActive: 0, physicalClosing: 0, pendingOpens: 0 });
}, 10000);
