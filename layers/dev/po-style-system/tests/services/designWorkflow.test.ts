import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { PO_PACKAGE_RESOURCE_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource, packageResourcePath } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import helpFile from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-style-system.server';

const helpResource = await Effect.runPromise(
  Effect.provideService(helpFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
);
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

describe('headless design workflow wiring', () => {
  it('advertises and loads the shipped skill through the generated server plugin, without a Pi host', async () => {
    const disposeResource = vi.fn();
    const disposeApi = vi.fn();
    const resources: PoHeadlessResource[] = [];
    const hostScope = await PoServerScope.open('host');
    const scope = await PoServerScope.open('session', hostScope);
    await scope.serve({
      host: {
        scope: 'session',
        context: { scope: 'session', cwd: '/repo', onNotice: vi.fn() },
        registerApi: () => ({ mounted: true, dispose: disposeApi }),
        registerChannel: () => ({ mounted: true, dispose: () => undefined }),
        registerMethod: () => ({ mounted: true, dispose: () => undefined }),
        mounted: () => [],
        mountedChannels: () => [],
      } as unknown as PoServerHostService,
      platform: {
        ...createNodePlatform(),
        homeDirectory: '/repo',
        env: () => ({ cleanup: async () => undefined }),
        packageResource: nodePackageResource,
      } as unknown as PoPlatform,
    });
    await scope.bind(PoHeadlessHost, {
      registerResource: (entry: PoHeadlessResource) => {
        resources.push(entry);
        return { dispose: disposeResource };
      },
      // An active session: the API activity starts at once and stops with its registration.
      registerActivity: (activity: { start: () => () => void }) => ({ dispose: activity.start() }),
    } as unknown as PoHeadlessHostService);
    // The design namespace registers into code mode softly; this host has no po-codemode.
    const notices: string[] = [];
    const installed = await scope.install([serverPlugin], { onNotice: (message) => notices.push(message) });
    expect(notices).toEqual([]);
    expect(installed).toContain(serverPlugin.name);
    try {
      // Design guidance skills ship in plugins/design; the layer only owns its tooling guides.
      expect(resources.map((entry) => entry.name).sort()).toEqual([
        'codemode-how-to-style-system',
        'help-how-to-style-system',
      ]);
      const guide = resources.find((entry) => entry.name === 'codemode-how-to-style-system')!;
      expect(guide).toMatchObject({ kind: 'skill', pinned: true });
      expect(guide.when).toBeUndefined();
      const guideText = await guide.read({} as never);
      expect(guideText).toBe(await readFile(guide.path!, 'utf8'));
      for (const method of [
        'sharedComponents',
        'appComponents',
        'cssClasses',
        'themes',
        'metadata',
        'check',
        'verify',
        'preview',
        'componentVisual',
      ]) {
        expect(guideText).toContain(`design.${method}`);
      }
      expect(guideText).toContain('automatically publishes');
      const help = resources.find((entry) => entry.name === 'help-how-to-style-system')!;
      expect(help).toMatchObject({ kind: 'skill', when: PO_HELP_WHEN });
      expect(help.pinned).toBeUndefined();
      expect(await help.read({} as never)).toBe(await readFile(help.path!, 'utf8'));
    } finally {
      await scope.dispose();
      await hostScope.dispose();
    }
    expect(disposeResource).toHaveBeenCalledTimes(2);
    expect(disposeApi).toHaveBeenCalledTimes(2);
  });

  it('keeps maintenance guidance behind Help and resolves its published source file', async () => {
    expect(helpResource.when).toEqual(PO_HELP_WHEN);
    expect(helpResource).not.toHaveProperty('pinned');
    expect(helpResource.path).toBe(
      packageResourcePath(
        new URL('../../dist/extensions/server.mjs', import.meta.url),
        'src/prompts/help-how-to-style-system/SKILL.md',
      ),
    );
    const text = await helpResource.read();
    expect(text).toContain('name: help-how-to-style-system');
    expect(text).toContain('maintenance');
    expect(text).toContain('style-system.renders');
  });

  it('publishes both CLI names and preserves the packed compatibility contract', async () => {
    const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    const compatibility = JSON.parse(
      await readFile(
        new URL('../../../../../packages/cli/po-cli/tests/fixtures/packageCompatibility.json', import.meta.url),
        'utf8',
      ),
    );
    expect(manifest.bin).toEqual({ 'po-style-system': './dist/cli.mjs', 'po-design': './dist/cli.mjs' });
    expect(compatibility['@agimon-ai/po-style-system'].bin).toEqual(manifest.bin);
    expect(manifest.files).toEqual(expect.arrayContaining(['src/prompts', 'llms.txt']));
    expect(manifest.files).not.toContain('skills');
    for (const name of ['codemode-how-to-style-system', 'help-how-to-style-system']) {
      const asset = `./src/prompts/${name}/SKILL.md`;
      expect(compatibility['@agimon-ai/po-style-system'].assets).toContain(asset);
      expect(await readFile(path.join(packageRoot, 'llms.txt'), 'utf8')).toContain(asset);
    }
    expect(manifest.exports['./skills/design-workflow/SKILL.md']).toBeUndefined();
  });
});
