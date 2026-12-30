import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { globalSettingsCachePath } from '@agimon-ai/po-config/config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { createConfigModelSettings, createWorkspaceModelSettings } from '../../src/builders/server/modelSettings';

describe('config model settings', () => {
  it('lets a PO_HOME environment inherit unset fields from ~/.po and keeps writes in its own home', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-model-settings-'));
    try {
      const environmentHome = path.join(home, 'checkout', '.po', 'dev');
      await fs.mkdir(path.join(home, '.po'), { recursive: true });
      await fs.mkdir(environmentHome, { recursive: true });
      await fs.writeFile(
        path.join(home, '.po', 'config.yaml'),
        'models:\n  default: vertex-anthropic/claude-opus-5-5\n  thinking: medium\n  pinned: [a/one]\nproviders:\n  packages: [/abs/provider]\n',
      );
      await fs.writeFile(path.join(environmentHome, 'config.yaml'), 'models:\n  pinned: [b/two]\n');
      const files = createNodePlatform().env(home);
      const store = createConfigModelSettings({
        files,
        homeDirectory: home,
        environment: { PO_HOME: environmentHome },
      });

      expect(await store.read()).toEqual({
        default: 'vertex-anthropic/claude-opus-5-5',
        thinking: 'medium',
        pinned: ['b/two'],
        packages: ['/abs/provider'],
      });

      await store.writeDefault('openai/gpt-x');
      expect((await store.read()).default).toBe('openai/gpt-x');
      expect(await fs.readFile(path.join(home, '.po', 'config.yaml'), 'utf8')).toContain('claude-opus-5-5');
      expect(await fs.readFile(path.join(environmentHome, 'config.yaml'), 'utf8')).toContain('openai/gpt-x');

      // ~/.po itself reads only its own file.
      expect(await createConfigModelSettings({ files, homeDirectory: home, environment: {} }).read()).toMatchObject({
        default: 'vertex-anthropic/claude-opus-5-5',
        pinned: ['a/one'],
      });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reads and writes models.defaultTier without touching models.default', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-model-settings-'));
    try {
      await fs.mkdir(path.join(home, '.po'), { recursive: true });
      await fs.writeFile(
        path.join(home, '.po', 'config.yaml'),
        'models:\n  default: a/fallback\n  tiers:\n    strong:\n      models: [c/strong]\n',
      );
      const store = createConfigModelSettings({
        files: createNodePlatform().env(home),
        homeDirectory: home,
        environment: {},
      });
      expect((await store.read()).defaultTier).toBeUndefined();
      await store.writeDefaultTier?.('strong');
      expect(await store.read()).toMatchObject({ default: 'a/fallback', defaultTier: 'strong' });
      await store.writeDefaultTier?.(undefined);
      const cleared = await store.read();
      expect(cleared.defaultTier).toBeUndefined();
      expect(cleared.default).toBe('a/fallback');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('workspace model settings', () => {
  it('lays the repository models over the host per field and per tier, and writes only the repository file', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-workspace-models-'));
    try {
      const workspace = path.join(home, 'repo');
      await fs.mkdir(path.join(home, '.po'), { recursive: true });
      await fs.mkdir(path.join(workspace, '.po'), { recursive: true });
      const hostFile = path.join(home, '.po', 'config.yaml');
      const repoFile = path.join(workspace, '.po', 'config.yaml');
      await fs.writeFile(
        hostFile,
        'models:\n  default: a/host\n  thinking: low\n  pinned: [a/one]\n  tiers:\n    fast:\n      models: [a/fast]\n    strong:\n      models: [a/strong]\n',
      );
      await fs.writeFile(repoFile, 'models:\n  default: b/repo\n  tiers:\n    strong:\n      models: [b/strong]\n');
      const files = createNodePlatform().env(home);
      const host = createConfigModelSettings({ files, homeDirectory: home, environment: {} });
      const store = createWorkspaceModelSettings({
        files,
        homeDirectory: home,
        environment: {},
        workspaceRoot: workspace,
        host,
      });

      expect(await store.read()).toEqual({
        default: 'b/repo',
        thinking: 'low',
        pinned: ['a/one'],
        tiers: { fast: { models: ['a/fast'] }, strong: { models: ['b/strong'] } },
      });
      expect(await store.overrides()).toEqual(['default', 'tiers']);

      await store.writeThinking('high');
      expect((await store.read()).thinking).toBe('high');
      expect((await host.read()).thinking).toBe('low');
      expect(await fs.readFile(hostFile, 'utf8')).not.toContain('high');
      expect(await fs.readFile(repoFile, 'utf8')).toContain('high');
      expect(await store.overrides()).toEqual(['default', 'thinking', 'tiers']);

      await store.clear();
      expect(await store.overrides()).toEqual([]);
      expect(await store.read()).toEqual(await host.read());
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reads models.defaultTier from the member global layer beneath the host, and a workspace wins over both', async () => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-model-settings-')));
    try {
      const repo = path.join(home, 'repo');
      await fs.mkdir(path.join(home, '.po', 'web'), { recursive: true });
      await fs.mkdir(path.join(repo, '.po'), { recursive: true });
      const member = { issuer: 'https://issuer.test', org: 'org', subject: 'me' };
      await fs.writeFile(
        path.join(home, '.po', 'web', 'hub-trust.json'),
        JSON.stringify({
          owner: { issuer: member.issuer, subject: member.subject },
          ownerNetworkId: member.org,
          issuers: [{ issuer: member.issuer }],
        }),
      );
      await fs.writeFile(
        globalSettingsCachePath(home, {}, cliHost.path),
        JSON.stringify({ binding: member, yaml: 'models:\n  defaultTier: fast\n  default: g/ignored\n' }),
      );
      const files = createNodePlatform().env(home);
      const host = createConfigModelSettings({ files, homeDirectory: home, environment: {} });
      expect(await host.read()).toEqual({ defaultTier: 'fast' });
      await fs.writeFile(path.join(home, '.po', 'config.yaml'), 'models:\n  defaultTier: standard\n');
      expect((await host.read()).defaultTier).toBe('standard');
      await fs.writeFile(path.join(repo, '.po', 'config.yaml'), 'models:\n  defaultTier: strong\n');
      const workspace = createWorkspaceModelSettings({
        files,
        homeDirectory: home,
        environment: {},
        workspaceRoot: repo,
        host,
      });
      expect((await workspace.read()).defaultTier).toBe('strong');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
