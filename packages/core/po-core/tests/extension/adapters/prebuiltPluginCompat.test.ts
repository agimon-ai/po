import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { isPoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import type { PoHeadlessCommand, PoHeadlessHook, PoHeadlessTool } from '../../../src/schemas/headless';

/**
 * Phase 0 compatibility fixture (decision D9): a bundle built before the Effect migration loads,
 * installs and serves its tool, command and hook through the published ABI without a rebuild.
 * It runs against the package's built exports, as a real host does, so run after `build`.
 */
it('loads a frozen prebuilt server bundle and serves its tool, command and hook', async () => {
  // A host imports a package bundle by URL.
  const bundle = new URL('../../fixtures/prebuilt-plugins/recording/server.mjs', import.meta.url).href;
  const imported: unknown = ((await import(bundle)) as { default: unknown }).default;
  expect(isPoEffectServerPlugin(imported)).toBe(true);

  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 's1', cwd: '/repo', onNotice: () => undefined },
  });
  const scope = await PoServerScope.open('session');
  const tools: PoHeadlessTool[] = [];
  const commands: PoHeadlessCommand[] = [];
  const hooks: PoHeadlessHook[] = [];
  const registration = { dispose: () => undefined };
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.bind(PoHeadlessHost, {
      registerTool: (tool: PoHeadlessTool) => (tools.push(tool), registration),
      registerCommand: (command: PoHeadlessCommand) => (commands.push(command), registration),
      registerHook: (hook: PoHeadlessHook) => (hooks.push(hook), registration),
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);

    expect(await scope.install([imported as never])).toEqual(['@test/prebuilt-recording']);
    expect(tools.map(({ name }) => name)).toEqual(['recording_tool']);
    expect(commands.map(({ name }) => name)).toEqual(['recording_command']);
    expect(hooks.map(({ name }) => name)).toEqual(['recording_hook']);
    const execution = { cwd: '/repo', client: { notify: () => undefined } } as never;
    await expect(tools[0]!.execute('call-1', { value: 'x' }, undefined, undefined, execution)).resolves.toEqual({
      content: [{ type: 'text', text: 'recorded x' }],
    });
    expect(hooks[0]!.handle({} as never, {} as never)).toEqual({ notes: ['recorded'] });
  } finally {
    await scope.dispose();
    host.dispose();
  }
});
