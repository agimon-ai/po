import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoConfinedWriteService } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createScaffoldRegistry, SCAFFOLD_REGISTRY_CONTRACT } from '@agimon-ai/po-scaffold';
import scaffoldPlugin from '@agimon-ai/po-scaffold/extensions/server';
import { expect, it, vi } from 'vitest';

import styleSystemPlugin from '../../generated/server';
import { main } from '../../src/bin/cli';

it('registers workspace-only templates that Scaffold renders and Design discovers', async () => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'po-style-system-templates-'));
  const registry = createScaffoldRegistry();
  const signal = new AbortController().signal;
  const sessionId = 'style-system-test';
  const host = (scope: 'host' | 'session') =>
    ({
      scope,
      context: { scope, sessionId, workspaceRoot },
      registerApi: () => ({ mounted: true, dispose: () => undefined }),
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
      registerMethod: () => ({ mounted: true, dispose: () => undefined }),
      mounted: () => [],
      mountedChannels: () => [],
    }) as unknown as PoServerHostService;
  const confinedWrite: PoConfinedWriteService = {
    async write(root, relativePath, content) {
      const target = path.join(root, relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, { flag: 'wx' });
    },
  };
  // Serving publishes po/fs over the workspace and the confined writer the scaffold writes through.
  const platform = { ...createNodePlatform({ homeDirectory: workspaceRoot }), confinedWrite };
  const hostScope = await PoServerScope.open('host');
  const session = await PoServerScope.open('session', hostScope);
  let namespace: PoCodemodeNamespace | undefined;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await hostScope.serve({ host: host('host'), platform });
    await hostScope.bind(SCAFFOLD_REGISTRY_CONTRACT, registry);
    await hostScope.install([styleSystemPlugin]);
    await vi.waitFor(() =>
      expect(registry.list()).toMatchObject([{ owner: '@agimon-ai/po-style-system', source: { id: 'style-system' } }]),
    );
    await session.serve({ host: host('session'), platform });
    await session.bind(PoHeadlessHost, {
      context: { selection: {} },
      assertActive: () => undefined,
      subscribeSelection: () => () => undefined,
      registerResource: () => ({ dispose: () => undefined }),
      registerActivity: () => ({ dispose: () => undefined }),
    } as unknown as PoHeadlessHostService);
    await session.bind(PO_CODEMODE_CONTRACT, {
      register: (_owner: string, contribution: PoCodemodeNamespace) => {
        if (contribution.name === 'scaffold') namespace = contribution;
        return { dispose: () => undefined };
      },
    } as unknown as PoCodemodeService);
    await session.install([scaffoldPlugin]);
    await vi.waitFor(() => expect(namespace?.name).toBe('scaffold'));
    const scaffold = namespace!.bind({ sessionId, signal, onDispose: () => undefined }) as Record<
      string,
      (input: unknown) => Promise<unknown>
    >;
    const variables = { name: 'StatusBadge' };
    const component = { set: 'style-system', boilerplate: 'component', variables };
    const story = { set: 'style-system', feature: 'story', variables, projectPath: '.' };
    await expect(scaffold.list({ path: 'StatusBadge.stories.tsx' })).resolves.toEqual([
      expect.objectContaining({ set: 'style-system', feature: 'story', projectPath: '.' }),
    ]);
    await expect(
      scaffold.list({ path: 'layers/web/po-spreadsheet/src/components/Button.stories.tsx' }),
    ).resolves.toEqual([
      expect.objectContaining({
        set: 'style-system',
        feature: 'story',
        projectPath: 'layers/web/po-spreadsheet/src/components',
      }),
    ]);
    await expect(scaffold.preview({ ...component, variables: {} })).rejects.toThrow();
    await expect(scaffold.preview({ ...component, destination: 'artifact' })).rejects.toThrow('destination');
    await expect(scaffold.previewFeature({ ...story, destination: 'artifact' })).rejects.toThrow('destination');
    await scaffold.create(component);
    const config = path.join(workspaceRoot, 'style-system.config.yaml');
    await writeFile(config, 'root: true\ntype: tailwind\n');
    await scaffold.add(story);
    expect(await readFile(config, 'utf8')).toBe('root: true\ntype: tailwind\n');
    const target = await readFile(path.join(workspaceRoot, 'StatusBadge.stories.tsx'), 'utf8');
    expect(target).toContain("tags: ['mockup', 'style-system']");
    expect(target).toContain('// parameters: { po: { interactions:');
    await scaffold.add({ ...story, variables: { name: 'Production', approvedProduction: true } });
    expect(await readFile(path.join(workspaceRoot, 'Production.stories.tsx'), 'utf8')).toContain(
      "tags: ['style-system']",
    );
    expect(await readFile(path.join(workspaceRoot, 'StatusBadge.tsx'), 'utf8')).toContain(
      'export function StatusBadge',
    );
    expect(await readFile(path.join(workspaceRoot, 'StatusBadge.stories.tsx'), 'utf8')).toContain(
      "import { StatusBadge } from './StatusBadge';",
    );
    expect(await main(['list-app-components', '--workspace', workspaceRoot, '--app-path', '.'])).toBe(0);
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('"name": "StatusBadge"');
  } finally {
    stdout.mockRestore();
    await session.dispose();
    await hostScope.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
  expect(registry.list()).toEqual([]);
});
