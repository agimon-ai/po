import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { webPluginRegistryForHost } from '@agimon-ai/po-web-dashboard/core';
import { describe, expect, it, vi } from 'vitest';

import type { BundleCache } from '../src/services/bundleCache';
import { createPluginRuntime } from '../src/services/pluginRuntime';

describe('liveRuntimeRemount integration (real webPluginRegistry + real createPluginRuntime)', () => {
  it('preserves untouched siblings on narrowing, keeps inherited workspace plugins across preserveInherited, and handles UI upgrade/rollback', async () => {
    const hostId = 'remount-integration-host';
    const registry = webPluginRegistryForHost(hostId);
    const counts = { aStart: 0, aStop: 0, bStart: 0, bStop: 0, wsStart: 0, wsStop: 0 };
    const sources: Record<string, string> = {
      '/ws.js': `
        const probe = require('probe');
        exports.nativePlugin = {
          id: 'ws-plugin',
          workspace: { start() { probe.wsStart += 1; return () => { probe.wsStop += 1; }; } },
        };
      `,
      '/a.js': `
        const probe = require('probe');
        exports.nativePlugin = {
          id: 'a',
          session: { start() { probe.aStart += 1; return () => { probe.aStop += 1; }; } },
        };
      `,
      '/b.js': `
        const probe = require('probe');
        exports.nativePlugin = {
          id: 'b',
          session: { start() { probe.bStart += 1; return () => { probe.bStop += 1; }; } },
        };
      `,
      '/ui-v1.js': 'exports.version = 1;',
      '/ui-v2.js': 'exports.version = 2;',
    };

    const runtime = createPluginRuntime({
      hostId,
      cache: {
        load: vi.fn(async (_id: string, _rev: number, path: string) => ({
          source: sources[path]!,
          manifest: { revision: 1, assets: [] },
        })),
      } as unknown as BundleCache,
      hostModules: { probe: counts },
      runtime: {} as WebPluginRuntime,
      fetchComposition: vi.fn(),
    });

    // 1. Mount workspace plugin + session [a, b].
    await runtime.mount(
      { scope: 'workspace', workspaceId: 'w1' },
      { id: 'ws-pub', revision: 1, pluginEntries: [['ws-plugin', '/ws.js']], plugins: ['ws-plugin'] },
    );
    const sessionMount = { scope: 'session' as const, sessionId: 's1', workspaceId: 'w1' };
    await runtime.mount(sessionMount, {
      id: 'sess-pub',
      revision: 1,
      pluginEntries: [
        ['a', '/a.js'],
        ['b', '/b.js'],
      ],
      plugins: ['a', 'b'],
    });
    expect(counts).toEqual({ aStart: 1, aStop: 0, bStart: 1, bStop: 0, wsStart: 1, wsStop: 0 });

    // 2. Narrow session [a, b] -> [a]: b stops, a is NOT restarted.
    await runtime.mount(sessionMount, {
      id: 'sess-pub',
      revision: 1,
      pluginEntries: [['a', '/a.js']],
      plugins: ['a'],
    });
    expect(counts).toEqual({ aStart: 1, aStop: 0, bStart: 1, bStop: 1, wsStart: 1, wsStop: 0 });

    // 3. Unmount session with preserveInherited: true stops local 'a' while keeping workspace binding alive.
    runtime.unmount(sessionMount, { preserveInherited: true });
    expect(counts.aStop).toBe(1);
    expect(counts.wsStop).toBe(0);
    registry.activateWebPluginWorkspace('w1');
    registry.activateWebPluginSession('s1');

    // 4. Final default unmount removes session cleanly.
    runtime.unmount(sessionMount);

    // 5. Forward host UI upgrade rev 1 -> rev 2, then rollback rev 2 -> rev 1 via stop(false).
    await runtime.mount(
      { scope: 'host' },
      { id: 'host-pub', revision: 1, uiEntry: '/ui-v1.js', pluginEntries: [], plugins: [] },
    );
    expect(runtime.activeUiRevision()).toBe(1);
    await runtime.mount(
      { scope: 'host' },
      { id: 'host-pub', revision: 2, uiEntry: '/ui-v2.js', pluginEntries: [], plugins: [] },
    );
    expect(runtime.activeUiRevision()).toBe(2);

    runtime.stop(false);
    expect(runtime.activeUiRevision()).toBeUndefined();
    await runtime.mount(
      { scope: 'host' },
      { id: 'host-pub', revision: 1, uiEntry: '/ui-v1.js', pluginEntries: [], plugins: [] },
    );
    expect(runtime.activeUiRevision()).toBe(1);
    runtime.stop(false);
  });
});
