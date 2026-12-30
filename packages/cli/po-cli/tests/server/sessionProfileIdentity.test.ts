import fs from 'node:fs';
import os from 'node:os';
import nativePath from 'node:path';
import path from 'node:path';

import { loadProfileCatalogAsync, resolveProfileAsync } from '@agimon-ai/po-config/profiles';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  bindProfileSourcesRefresh,
  createProfileSources,
  createSessionProfileIdentityResolver,
  PROFILE_SOURCES_CONTRACT,
} from '@agimon-ai/po-profile';
import { Path as TestPath, Effect as TestEffect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { resolveHarnessProfile } from '../../src/builders/cli/harnessContext';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
const testPath = TestPath.make({
  ...TestEffect.runSync(TestEffect.provide(TestPath.Path, TestPath.layer)),
  ...nativePath,
});

const PNG_A = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000000d494844520001', 'hex').toString('base64')}`;
const PNG_B = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000000d494844520002', 'hex').toString('base64')}`;
const temporaries: string[] = [];

afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-session-profile-id-')));
  temporaries.push(dir);
  return dir;
}

describe('po CLI session profile identity wiring', () => {
  it('propagates configRoot, homeDirectory, and PO_HOME through resolveHarnessOptions and resolveHarnessProfile', async () => {
    const root = tempDir();
    const repo = path.join(root, 'repo');
    const poHome = path.join(root, 'custom-po-home');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(poHome, 'agents', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(poHome, 'agents', 'custom', 'profile.md'), '---\nname: Custom\n---\nCustom persona.');
    fs.writeFileSync(
      path.join(poHome, 'profiles.yaml'),
      'profiles:\n  entries:\n    custom:\n      persona: agents/custom\n  defaultProfile: custom\n',
    );

    const options = await resolveHarnessOptions({
      args: ['--cwd', repo],
      cwd: repo,
      environment: { HOME: root, PO_HOME: poHome },
    });
    expect(options.profile).toBe('custom');
    const resolved = await resolveHarnessProfile(options);
    expect(resolved?.name).toBe('custom');
    expect(resolved?.identity?.name).toBe('Custom');
    expect(
      (await loadProfileCatalogAsync(cliHost.files(repo), repo, context, root, { PO_HOME: poHome }, path))
        .defaultProfile,
    ).toBe('custom');
    expect(
      (await resolveProfileAsync(cliHost.files(repo), repo, 'custom', context, root, { PO_HOME: poHome }, path)).name,
    ).toBe('custom');
  });

  it('refreshes live hub session avatars when ProfileSources emits onChange across server scopes', async () => {
    const root = tempDir();
    const sources = createProfileSources();
    let currentIcon = PNG_A;
    let notify: (() => void) | undefined;
    sources.register('unsendbox', {
      list: () => [
        {
          name: 'agent-1',
          source: 'unsendbox:agent-1',
          files: { 'profile.md': '---\nname: Agent One\n---\nPersona.' },
          icon: currentIcon,
        },
      ],
      onChange: (cb) => {
        notify = cb;
        return () => {
          if (notify === cb) notify = undefined;
        };
      },
    });

    const hostRoot = await PoServerScope.open('host');
    await hostRoot.bind(PROFILE_SOURCES_CONTRACT, sources);

    const platform = createNodePlatform();
    const hub = createHeadlessHub({
      platform,
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveSessionProfileIdentity: createSessionProfileIdentityResolver({
        path: testPath,
        fs: platform.env(root),
        context,
        sourcesForScope: () => sources,
        onSourceReady: () => {
          void hub.refreshSessionProfiles?.();
        },
      }),
    });

    const refreshBinding = bindProfileSourcesRefresh([hostRoot], () => {
      void hub.refreshSessionProfiles?.();
    });

    try {
      const hostStub = {
        runtime: {
          exited: new Promise<number>(() => undefined),
          session: { snapshot: async () => ({}) },
          customSnapshot: async () => ({ available: false }),
          readResumeStatistics: async () => undefined,
        } as never,
        host: undefined,
        toolSurface: {} as never,
        mcpSurface: {} as never,
        preparePackages: async () => undefined,
        activatePackages: async () => undefined,
        canDispatch: () => true,
        onPresentationFrame: () => () => undefined,
        onSelection: (listener: (sel: { profile?: string }) => void) => {
          listener({ profile: 'agent-1' });
          return () => undefined;
        },
        respondToExtensionUi: () => false,
        dispose: async () => undefined,
      };
      hub.register({
        id: 's1',
        name: 'S1',
        cwd: root,
        configRoot: root,
        configHomeDirectory: root,
        createdAt: 'now',
        host: hostStub as never,
      });

      const owner = { name: 'agent-1', origin: 'plugin' as const, sourceId: 'unsendbox', bindingKey: null };
      await hub.sessionService.bindCommunication!('s1').setPeerProfile!({
        catalogKey: 'k1',
        label: 'Agent One',
        identity: owner,
        capabilities: [],
      });

      await vi.waitFor(() => expect(hub.session('s1')?.profile?.iconVersion).toBeDefined());
      const v1 = hub.session('s1')?.profile?.iconVersion;

      currentIcon = PNG_B;
      notify?.();

      await vi.waitFor(() => expect(hub.session('s1')?.profile?.iconVersion).not.toBe(v1));
      expect(profileOwnerKey(owner)).toContain('unsendbox');
    } finally {
      refreshBinding.dispose();
      await hub.close();
      await hostRoot.dispose();
    }
  });
});
