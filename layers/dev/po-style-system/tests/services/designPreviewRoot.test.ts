import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import type { DesignPreviewInput, DesignPreviewResult } from '../../src/services/designOperations/type';

const mocks = vi.hoisted(() => ({ prerenderComponent: vi.fn(), createBundlerChildLauncher: vi.fn() }));

vi.mock('@agimon-ai/po-style-system-tooling', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-style-system-tooling')>()),
  createBundlerChildLauncher: mocks.createBundlerChildLauncher,
  getBundlerServiceFromConfig: async () => ({
    prerenderComponent: mocks.prerenderComponent,
    cleanup: async () => undefined,
  }),
}));

/** Mount the generated plugin on the real Node platform, so admission decides which capabilities it receives. */
async function mountPreview(root: string, temporary: string) {
  let namespace!: PoCodemodeNamespace;
  const mounted = { mounted: true, dispose: () => undefined };
  const host = {
    scope: 'session',
    context: {
      scope: 'session',
      sessionId: 'owner',
      workspaceRoot: root,
      cwd: root,
      environment: { ...process.env, [PO_SESSION_TEMP_DIR]: temporary },
      onNotice: vi.fn(),
    },
    registerApi: () => mounted,
    registerChannel: () => mounted,
    registerMethod: () => mounted,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const outer = await PoServerScope.open('host');
  const session = await PoServerScope.open('session', outer);
  await session.serve({ host, platform: createNodePlatform() });
  await session.bind(PO_CODEMODE_CONTRACT, {
    register: (_source: string, contribution: PoCodemodeNamespace) => {
      namespace = contribution;
      return { dispose: () => undefined };
    },
  } as unknown as PoCodemodeService);
  expect(await session.install([serverPlugin])).toContain(serverPlugin.name);
  const members = namespace.bind({
    sessionId: 'owner',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  }) as { preview: (input: DesignPreviewInput) => Promise<DesignPreviewResult> };
  return {
    members,
    close: async () => {
      await session.dispose();
      await outer.dispose();
    },
  };
}

describe('style-system root on the Node platform', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-design-root-')));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('indexes a story and can spawn its bundler with the capabilities the host admits', async () => {
    const artifact = path.join(root, 'app', '.tmp', 'dist-test');
    await fs.mkdir(artifact, { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{"name":"fixture"}');
    await fs.writeFile(path.join(root, 'app', 'package.json'), '{"name":"app"}');
    await fs.writeFile(
      path.join(root, 'app', 'Button.stories.tsx'),
      "export default { title: 'Button' }; export const Primary = {};",
    );
    const htmlFilePath = path.join(artifact, 'index.html');
    await fs.writeFile(htmlFilePath, '<button>Preview</button>');
    mocks.prerenderComponent.mockResolvedValue({ htmlFilePath });
    const mounted = await mountPreview(root, path.join(root, 'output'));
    try {
      const result = await mounted.members.preview({
        appPath: 'app',
        storyPath: 'app/Button.stories.tsx',
        storyExport: 'Primary',
      });
      expect(result.html).toContain('<button>Preview</button>');

      const entry = path.join(root, 'child.mjs');
      await fs.writeFile(entry, '');
      const spawnChild = mocks.createBundlerChildLauncher.mock.calls[0]![1] as (entry: URL) => {
        once(event: 'exit', listener: (code: number | null) => void): unknown;
      };
      const code = await new Promise((resolve) => spawnChild(pathToFileURL(entry)).once('exit', resolve));
      expect(code).toBe(0);
    } finally {
      await mounted.close();
    }
  });
});
