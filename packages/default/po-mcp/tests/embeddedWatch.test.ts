import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePhysicalWatchRegistry, createNodePlatform } from '@agimon-ai/po-host-node';
import type { ProxyHostService } from '@agimon-ai/po-mcp-proxy';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { buildMcpHostRoot } from '../src/extensions/(backend)/_lib/hostRoot';

it('shares Node physical watches with embedded MCP and drains its lease independently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-watch-'));
  const registry = createNodePhysicalWatchRegistry();
  const platform = createNodePlatform({ watch: { registry, mode: 'native' } });
  const scope = await PoServerScope.open('session');
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 'test', onNotice: () => undefined },
  });
  let proxy!: ProxyHostService;
  const root = defineRoot(
    Effect.map(buildMcpHostRoot, (value) => {
      proxy = value.proxyHost!;
      return value;
    }),
  );
  const plugin = defineEffectServerPlugin({ name: 'embedded-watch', session: { roots: [root], contributions: {} } });
  try {
    await scope.serve({ host, platform });
    await scope.install([plugin]);
    const direct = await platform
      .env(directory)
      .watch([{ path: directory, recursive: true }], () => {}, BACKGROUND_CONTEXT);
    if (!direct.ok) throw direct.error;
    const baseline = registry.stats();
    expect(baseline.opens).toBeGreaterThan(0);
    const iterator = proxy.fs.watch(directory, { recursive: true })[Symbol.asyncIterator]();
    const read = iterator.next();
    try {
      await vi.waitFor(() => expect(registry.stats().logicalSubscriptions).toBe(baseline.logicalSubscriptions * 2));
      expect(registry.stats().opens).toBe(baseline.opens);
      expect(registry.stats().physicalActive).toBe(baseline.physicalActive);
    } finally {
      await iterator.return?.();
      await read;
    }
    expect(registry.stats().logicalSubscriptions).toBe(baseline.logicalSubscriptions);
    await direct.value.stop(BACKGROUND_CONTEXT);
    expect(registry.stats().logicalSubscriptions).toBe(0);
  } finally {
    await scope.dispose();
    host.dispose();
    await registry.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
