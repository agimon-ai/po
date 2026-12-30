import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { fileLinkMentions, fileTabForPath, qualifyHostId, resetWebPlugins } from '@agimon-ai/po-web-dashboard/core';
import { afterEach, expect, it, vi } from 'vitest';

import type { BundleCache } from '../src/services/bundleCache';
import { createPluginRuntime } from '../src/services/pluginRuntime';

afterEach(() => resetWebPlugins());

it('loads native file links into the same host registry for transcript taps and composer references', async () => {
  const sessionId = qualifyHostId('11111111-1111-4111-8111-111111111111', 'session');
  const source = `exports.nativePlugin = {
    id: 'artifacts', session: { fileLinks: {
      subscribe: function () { return function () {}; },
      fingerprint: function () { return ''; },
      resolve: function (sessionId, path) { return { id: sessionId + ':' + path, label: 'brief.md', panel: function () { return null; } }; },
      mentions: function (sessionId, query) { return [{ path: 'artifact:host/brief.md', detail: 'Artifacts' }].filter(function (item) { return item.path.includes(query); }); }
    } }
  };`;
  const runtime = createPluginRuntime({
    hostId: '11111111-1111-4111-8111-111111111111',
    cache: { load: vi.fn(async () => ({ source })) } as unknown as BundleCache,
    hostModules: {},
    runtime: {} as WebPluginRuntime,
    fetchComposition: vi.fn(),
  });
  try {
    await runtime.mount(
      { scope: 'session', sessionId, workspaceId: qualifyHostId('11111111-1111-4111-8111-111111111111', 'workspace') },
      { id: 'native', revision: 1, pluginEntries: [['artifacts', '/native.js']] },
    );
    expect(fileTabForPath(sessionId, 'artifact:host/brief.md')?.label).toBe('brief.md');
    expect(fileLinkMentions(sessionId, 'brief')).toEqual([{ path: 'artifact:host/brief.md', detail: 'Artifacts' }]);
    expect(fileLinkMentions(qualifyHostId('22222222-2222-4222-8222-222222222222', 'session'), 'brief')).toEqual([]);
  } finally {
    runtime.stop();
  }
});
