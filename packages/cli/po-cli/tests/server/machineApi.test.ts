import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createProviderCapabilities } from '@agimon-ai/po-core/modelGateway';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { createMachineApi } from '../../src/builders/server/machineApi';
import { createConfigModelSettings } from '../../src/builders/server/modelSettings';

describe('createMachineApi', () => {
  it('requires a host mount and starts cleanly on host scope', async () => {
    const registry = createProviderCapabilities();
    const api = createMachineApi({
      capabilities: () => registry,
      files: new NodeExecutionEnv({ cwd: process.cwd() }),
      modelSettings: {
        read: async () => ({}),
        writeDefault: async () => {},
        writePinned: async () => {},
        writeThinking: async () => {},
      },
    });
    expect(api.basePath).toBe('po');
    expect(() => api.start({ scope: 'session', onNotice: vi.fn() })).toThrow('host mount');

    const handler = api.start({ scope: 'host', onNotice: vi.fn() });
    const res = await handler.fetch(new Request('http://localhost/default-thinking', { method: 'GET' }));
    expect(res.status).toBe(200);
    try {
      const list = async () => {
        const response = await handler.fetch(new Request('http://localhost/providers'));
        expect(response.status).toBe(200);
        const { providers } = (await response.json()) as { providers: { id: string; poFeatures?: unknown }[] };
        expect(providers.find(({ id }) => id === 'openai')).not.toHaveProperty('poFeatures');
        return providers.find(({ id }) => id === 'openai-codex')?.poFeatures;
      };
      expect(await list()).toMatchObject({ requests: [] });
      const scopes = ['api.connectors.invoke', 'api.connectors.read'];
      const dispose = registry.requestScopes('openai-codex', scopes, { pluginId: 'voice', capability: 'connectors' });
      expect(await list()).toMatchObject({ requests: [{ pluginIds: ['voice'], capability: 'connectors', scopes }] });
      dispose();
      expect(await list()).toMatchObject({ requests: [] });
    } finally {
      handler.close?.();
    }
  });

  it('serves only workspace model settings on a workspace mount, backed by the workspace config', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-machine-api-workspace-'));
    try {
      const workspace = path.join(home, 'repo');
      await fs.mkdir(path.join(home, '.po'), { recursive: true });
      await fs.mkdir(path.join(workspace, '.po'), { recursive: true });
      const hostFile = path.join(home, '.po', 'config.yaml');
      const repoFile = path.join(workspace, '.po', 'config.yaml');
      await fs.writeFile(hostFile, 'models:\n  default: a/host\n  thinking: low\n');
      await fs.writeFile(repoFile, 'models:\n  default: b/repo\n');
      const files = createNodePlatform().env(home);
      const bumpRevision = vi.fn();
      const api = createMachineApi({
        files,
        modelSettings: createConfigModelSettings({ files, homeDirectory: home, environment: {} }),
      });
      expect(() => api.start({ scope: 'workspace', onNotice: vi.fn() })).toThrow('host mount');
      const handler = api.start({
        scope: 'workspace',
        workspaceRoot: workspace,
        homeDirectory: home,
        environment: {},
        bumpRevision,
        onNotice: vi.fn(),
      });
      const send = (pathname: string, init?: RequestInit) =>
        handler.fetch(new Request(`http://localhost${pathname}`, init));
      try {
        expect((await send('/providers')).status).toBe(404);
        expect((await send('/model-overrides', { method: 'POST' })).status).toBe(405);
        expect(await (await send('/model-overrides')).json()).toEqual({ fields: ['default'] });
        expect(await (await send('/default-model')).json()).toMatchObject({ model: 'b/repo' });

        const saved = await send('/default-thinking', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ thinking: 'high' }),
        });
        expect(saved.status).toBe(200);
        expect(await fs.readFile(repoFile, 'utf8')).toContain('high');
        expect(await fs.readFile(hostFile, 'utf8')).not.toContain('high');
        expect(await (await send('/model-overrides')).json()).toEqual({ fields: ['default', 'thinking'] });

        const cleared = await send('/model-overrides', { method: 'DELETE' });
        expect(await cleared.json()).toEqual({ fields: [] });
        expect(bumpRevision).toHaveBeenCalledWith('providers');
        expect(await (await send('/default-model')).json()).toMatchObject({ model: 'a/host' });
      } finally {
        handler.close?.();
      }
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
