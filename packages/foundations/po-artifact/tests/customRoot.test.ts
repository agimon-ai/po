import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createWorkspaceConfigService, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PO_FS_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_ARTIFACT_DIR_ENV } from '../src/constants/artifacts';
import { createArtifactAdmin, resolveWorkspaceArtifactDirectory } from '../src/services/artifactAdmin';
import { createArtifactAdminNamespace } from '../src/services/artifactAdmin/namespace';
import { artifactRoot, resolveWorkspaceArtifactRoot, validateArtifactParent } from '../src/services/artifactFiles';
import { createArtifactSession, type ArtifactSessionInput } from '../src/services/artifactSession';
import { testPath } from './testPath';

let base: string;
let workspace: string;
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-custom-root-')));
  workspace = path.join(base, 'ws');
  await fs.mkdir(workspace);
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe('custom artifact root', () => {
  it('resolves a relative parent to <workspace>/<parent>/<id> without creating it', async () => {
    const root = await resolveWorkspaceArtifactRoot(
      testPath,
      workspace,
      '.po/tmp/artifacts',
      's_1',
      undefined,
      nodeArtifactFiles,
    );
    expect(root).toBe(path.join(workspace, '.po/tmp/artifacts/s_1'));
    await expect(fs.stat(root)).rejects.toThrow();
  });

  it.each(['/abs', '../x', 'a/../b', 'a//b', './a', 'a\\b', '', 'a\0b'])('rejects parent %j', (parent) => {
    expect(() => validateArtifactParent(parent)).toThrow(/artifact (parent|path)/);
  });

  it('refuses a symlinked component that escapes the workspace', async () => {
    const outside = path.join(base, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(workspace, 'link'));
    await expect(
      resolveWorkspaceArtifactRoot(testPath, workspace, 'link/artifacts', 's_1', undefined, nodeArtifactFiles),
    ).rejects.toThrow('symlink');
  });

  it('refuses a symlinked session folder', async () => {
    await fs.mkdir(path.join(workspace, 'a'));
    await fs.symlink(base, path.join(workspace, 'a', 's_1'));
    await expect(
      resolveWorkspaceArtifactRoot(testPath, workspace, 'a', 's_1', undefined, nodeArtifactFiles),
    ).rejects.toThrow('symlink');
  });

  it('artifactRoot honours only a well-formed pinned root and keeps the default otherwise', () => {
    const environment = { HOME: base };
    const pinned = path.join(workspace, 'p', 's_1');
    expect(artifactRoot(testPath, 's_1', { ...environment, [SESSION_ARTIFACT_DIR_ENV]: pinned })).toBe(pinned);
    expect(artifactRoot(testPath, 's_1', environment)).toContain('po-artifacts');
    for (const bad of ['rel/s_1', path.join(workspace, 'other'), `${workspace}/x/../s_1`])
      expect(() => artifactRoot(testPath, 's_1', { ...environment, [SESSION_ARTIFACT_DIR_ENV]: bad })).toThrow(
        'pinned',
      );
  });
});

describe('artifact admin', () => {
  const setup = async () => {
    const home = path.join(base, 'home');
    await fs.mkdir(home);
    const platform = createNodePlatform();
    const environment = { HOME: home };
    const io = { fs: platform.env(home), context: BACKGROUND_CONTEXT, environment, homeDirectory: home };
    const config = createWorkspaceConfigService({ ...io, path: testPath, workspaceRoot: workspace });
    return {
      io,
      config,
      admin: createArtifactAdmin(testPath, { ...io, workspaceRoot: workspace, workspaceConfig: () => config }),
    };
  };

  it('writes the workspace config, reads it back, and admission resolves only that value', async () => {
    const { io, config, admin } = await setup();
    expect(
      await resolveWorkspaceArtifactDirectory(testPath, {
        workspaceConfig: config,
        homeDirectory: io.homeDirectory,
        workspaceRoot: workspace,
        checkoutRoot: workspace,
        sessionId: 's_1',
        fs: io.fs,
      }),
    ).toBeUndefined();
    const checkoutRoot = path.join(base, 'worktree');
    await fs.mkdir(checkoutRoot);
    const saved = await admin.setParent({ parent: '.po/tmp/artifacts' });
    expect(saved).toMatchObject({ parent: '.po/tmp/artifacts', appliesTo: 'new sessions' });
    expect(await fs.readFile(path.join(workspace, '.po', 'config.yaml'), 'utf8')).toContain('.po/tmp/artifacts');
    expect(
      await resolveWorkspaceArtifactDirectory(testPath, {
        workspaceConfig: config,
        homeDirectory: io.homeDirectory,
        workspaceRoot: workspace,
        checkoutRoot,
        sessionId: 's_1',
        fs: io.fs,
      }),
    ).toBe(path.join(checkoutRoot, '.po/tmp/artifacts/s_1'));
    // A host-level value is never inherited.
    await fs.writeFile(path.join(io.homeDirectory, '.po-host.yaml'), '');
    expect((await admin.clearParent()).parent).toBeUndefined();
    expect(
      await resolveWorkspaceArtifactDirectory(testPath, {
        workspaceConfig: config,
        homeDirectory: io.homeDirectory,
        workspaceRoot: workspace,
        checkoutRoot: workspace,
        sessionId: 's_1',
        fs: io.fs,
      }),
    ).toBeUndefined();
  });

  it('pins only the injected workspace parent for each new session without opening config on the plugin filesystem', async () => {
    const { io, config: service } = await setup();
    const { settings } = await service.read();
    const file = path.join(workspace, '.po', 'config.yaml');
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, 'artifacts:\n  parent: disk\n');
    const readFile = vi.spyOn(io.fs, 'readTextFile').mockRejectedValue(new Error('unexpected config read'));
    let parent = 'first';
    const config = {
      read: async () => ({ path: file, text: undefined, settings: { ...settings, artifacts: { parent } } }),
    };
    const admin = createArtifactAdmin(testPath, { ...io, workspaceRoot: workspace, workspaceConfig: () => config });
    const admit = (sessionId: string) =>
      resolveWorkspaceArtifactDirectory(testPath, {
        workspaceConfig: config,
        workspaceRoot: workspace,
        checkoutRoot: workspace,
        sessionId,
        homeDirectory: io.homeDirectory,
        fs: io.fs,
      });
    const pinned = await admit('s_1');
    parent = 'second';
    expect(await admin.settings()).toMatchObject({ parent, file });
    expect(await admit('s_2')).toBe(path.join(workspace, 'second/s_2'));
    expect(pinned).toBe(path.join(workspace, 'first/s_1'));
    expect(readFile).not.toHaveBeenCalled();
  });

  it('refuses an escaping symlink before writing anything', async () => {
    const { admin } = await setup();
    await fs.symlink(base, path.join(workspace, 'link'));
    await expect(admin.setParent({ parent: 'link/artifacts' })).rejects.toThrow('symlink');
    await expect(admin.setParent({ parent: '../x' })).rejects.toThrow('Invalid artifact path');
    await expect(fs.stat(path.join(workspace, '.po', 'config.yaml'))).rejects.toThrow();
  });

  it('registers the admin namespace once with a declarative Help condition and refuses calls outside Help', async () => {
    const { io, config } = await setup();
    const host = await PoServerScope.open('host');
    const ws = await PoServerScope.open('workspace', host);
    const scope = await PoServerScope.open('session', ws);
    let locale: string | undefined;
    await host.bind(PO_LANG_CONTRACT, {
      locales: () => ['zh-CN'],
      register: () => () => undefined,
      t: (locale, key, fallback, vars) =>
        translateMessage(
          {
            'zh-CN': {
              'artifact.approval.source': '文件',
              'artifact.approval.defaultFolder': '为新会话使用默认产物文件夹',
            },
          },
          locale,
          key,
          fallback,
          vars,
        ),
    });
    await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => locale });
    const dispose = vi.fn();
    const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => ({ dispose }));
    await host.bind(PO_FS_CONTRACT, io.fs);
    const withdraw = await ws.bind(PO_WORKSPACE_CONFIG_CONTRACT, config);
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as never);
    let selection = { state: { mode: [] } } as unknown as PoHeadlessSelection;
    let update: ((value: PoHeadlessSelection) => void) | undefined;
    const runtime = createArtifactSession(testPath, {
      host: { context: { environment: io.environment } } as unknown as ArtifactSessionInput['host'],
      agent: {
        assertActive: vi.fn(),
        get context() {
          return { selection, sessionId: 's_1', repoRoot: workspace };
        },
        subscribeSelection(listener: (value: PoHeadlessSelection) => void) {
          update = listener;
          return () => {
            update = undefined;
          };
        },
      } as unknown as ArtifactSessionInput['agent'],
    });
    try {
      scope.own(runtime.bind(scope));
      expect(register).toHaveBeenCalledOnce();
      expect(update).toBeUndefined();
      selection = { ...selection, state: { mode: ['help'] } };
      const namespace = register.mock.calls[0]![1];
      expect(namespace).toMatchObject({
        name: 'artifactAdmin',
        when: { state: { mode: 'help' } },
        access: { caller: 'main' },
      });
      const describe = () => namespace.approval!.clearParent!.describe({});
      expect((await describe()).title).toBe('Use the default artifact folder for new sessions');
      locale = 'zh-CN';
      const chinese = await describe();
      expect(chinese).toMatchObject({ source: '文件', title: '为新会话使用默认产物文件夹' });
      locale = 'en';
      expect((await describe()).title).toBe('Use the default artifact folder for new sessions');
      expect(chinese.title).toBe('为新会话使用默认产物文件夹');
      const api = namespace.bind({
        sessionId: 's_1',
        signal: new AbortController().signal,
        caller: 'main',
        onDispose: () => undefined,
      } as never) as { settings(): Promise<unknown> };
      await expect(api.settings()).resolves.toMatchObject({ appliesTo: 'new sessions' });
      await withdraw();
      await expect(api.settings()).rejects.toThrow('Workspace config is unavailable');
      const source = await config.read();
      await ws.bind(PO_WORKSPACE_CONFIG_CONTRACT, {
        ...config,
        read: async () => ({ ...source, settings: { ...source.settings, artifacts: { parent: 'rebound' } } }),
      });
      await expect(api.settings()).resolves.toMatchObject({ parent: 'rebound' });
      selection = { ...selection, state: { mode: [] } };
      expect(register).toHaveBeenCalledOnce();
      await expect(api.settings()).rejects.toThrow('Help mode');
    } finally {
      await runtime.onDispose();
      await scope.dispose();
      await ws.dispose();
      await host.dispose();
    }
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('requires approval, the main agent and Help mode', async () => {
    const { admin } = await setup();
    let available = true;
    const namespace = createArtifactAdminNamespace({
      sessionId: 's_1',
      admin,
      assertAvailable: () => {
        if (!available) throw new Error('artifactAdmin needs Help mode.');
      },
    });
    expect(namespace.approval?.['setParent']?.requirement).toBe('human');
    expect(namespace.approval?.['clearParent']?.requirement).toBe('human');
    const run = (caller: 'main' | 'child', sessionId = 's_1') =>
      namespace.bind({
        sessionId,
        caller,
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(run('child').setParent!({ parent: 'a' })).rejects.toThrow('needs the main agent');
    expect(() => run('main', 's_2')).toThrow('another session');
    available = false;
    await expect(run('main').settings!()).rejects.toThrow('Help mode');
  });
});
