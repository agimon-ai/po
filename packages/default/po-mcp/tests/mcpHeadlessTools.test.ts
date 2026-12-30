import fs from 'node:fs/promises';
import os from 'node:os';

import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import {
  PO_ATTACHMENT_FILES_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, nodeAttachmentFiles, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { PO_MCP_CONNECTIONS_CONTRACT, PO_MCP_CONTRACT } from '@agimon-ai/po-session/mcpOutbound';
import { describe, expect, it, vi } from 'vitest';

import {
  createMcpServerRoot,
  type McpServerRootContext,
} from '../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import {
  bindMcpHeadlessTool,
  MCP_HEADLESS_TOOLS_SERVICE,
  type McpHeadlessToolCatalog,
} from '../src/services/mcpHeadlessTools';
import { path } from './hostPath';

function contextFor(tool: PoHeadlessTool, lifecycle: AbortController) {
  const get = vi.fn(<T>(name: string): T | undefined => {
    if (name !== MCP_HEADLESS_TOOLS_SERVICE) return undefined;
    return { get: (toolName: string) => (toolName === tool.name ? tool : undefined) } as T;
  });
  const context = {
    execution: {} as PoHeadlessExecutionContext,
    services: { get },
    selection: { read: vi.fn(), change: vi.fn() },
    signal: lifecycle.signal,
  } as unknown as PoMcpPluginContext;
  return { context, get };
}

/** A plugin scope that records what the root provides; nothing else is bound, so every follow stays idle. */
function fakeScope() {
  const bindings = new Map<string, unknown>();
  const scope = {
    provide: async (contract: { name: string }, value: unknown) => {
      bindings.set(contract.name, value);
      return async () => {
        bindings.delete(contract.name);
      };
    },
    resolve: (contract: { key?: string; name?: string }) =>
      contract?.key === PO_ATTACHMENT_FILES_CONTRACT.key || contract?.name === PO_ATTACHMENT_FILES_CONTRACT.name
        ? nodeAttachmentFiles
        : contract?.key === PO_GUARDED_FILES_CONTRACT.key || contract?.name === PO_GUARDED_FILES_CONTRACT.name
          ? nodeGuardedFiles
          : undefined,
    follow: () => () => undefined,
  } as unknown as PoServerScopeService;
  return { scope, bindings };
}

describe('MCP headless tools', () => {
  it('mounts the root-owned mcp_use tool instead of creating a second runtime', async () => {
    const root = createMcpServerRoot({ path });
    const { scope, bindings } = fakeScope();
    const release = await root.mount(scope);
    try {
      const catalog = bindings.get(MCP_HEADLESS_TOOLS_SERVICE) as McpHeadlessToolCatalog | undefined;
      expect(catalog?.get('mcp_use')).toBe(root.value.tools[0]);
    } finally {
      await release();
      await root.onDispose();
    }
  });

  it('withdraws published contracts if follow registration fails', async () => {
    const root = createMcpServerRoot({ path });
    const { scope, bindings } = fakeScope();
    const failure = new Error('Registration refused');
    vi.spyOn(scope, 'follow').mockImplementationOnce(() => {
      throw failure;
    });
    try {
      await expect(root.mount(scope)).rejects.toBe(failure);
      expect(bindings.size).toBe(0);
    } finally {
      await root.onDispose();
    }
  });
  it('provides private connections independently of the public catalog and retires them with the scope', async () => {
    const root = createMcpServerRoot({ path });
    const { scope, bindings } = fakeScope();
    const release = await root.mount(scope);
    try {
      expect(bindings.has(PO_MCP_CONNECTIONS_CONTRACT.name)).toBe(false);
      expect(bindings.has(PO_MCP_CONTRACT.name)).toBe(true);
      expect(root.value.sessionTools.project()).toEqual([]);
      const connections = root.value.privateConnections;
      await expect(
        connections.connect({
          owner: '@example/plugin',
          url: 'http://public.example/mcp',
          lifetime: new AbortController().signal,
        }),
      ).rejects.toThrow('HTTPS');
      await release();
      expect(bindings.has(PO_MCP_CONTRACT.name)).toBe(false);
      await expect(
        connections.connect({
          owner: '@example/plugin',
          url: 'https://public.example/mcp',
          lifetime: new AbortController().signal,
        }),
      ).rejects.toThrow('retired');
    } finally {
      await root.onDispose();
    }
  });

  it('binds transfer tools without external MCP selection and saves into the owning session', async () => {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-transfer-catalog-')));
    const lifecycle = new AbortController();
    const shareFile = vi.fn(async () => ({
      url: 'https://files.example/report',
      fileName: 'report.txt',
      mimeType: 'text/plain',
      size: 2,
      expiresAt: 123,
      maxDownloads: 3,
      revoke: vi.fn(),
    }));
    const { scope, bindings } = fakeScope();
    const root = createMcpServerRoot({
      scope,
      signal: lifecycle.signal,
      path: createNodePlatform().path,
      host: { context: { shareFile, homeDirectory: directory } },
      agent: {
        context: {
          sessionId: 'bound-session',
          cwd: directory,
          environment: { PO_HOME: directory },
        },
        registerTool: () => ({ dispose: () => undefined }),
        subscribeSelection: () => () => undefined,
      },
    } as unknown as McpServerRootContext);
    const release = await root.mount(scope);
    try {
      expect(bindings.get(MCP_HEADLESS_TOOLS_SERVICE)).toBeDefined();
      const context = {
        services: { get: (name: string) => bindings.get(name) },
        signal: lifecycle.signal,
        execution: {} as PoHeadlessExecutionContext,
      } as unknown as PoMcpPluginContext;
      const share = bindMcpHeadlessTool(context, 'share_file');
      const save = bindMcpHeadlessTool(context, 'save_file');
      expect(share._meta?.['po/fileTransfer']).toBe(true);
      expect(save._meta).toEqual({ 'po/fileTransfer': true, 'openai/fileParams': ['file'] });
      expect(root.value.sessionTools.project()).toEqual([]);
      const input = { file: { name: 'report.txt', data_base64: 'aGk=' } };
      const attachment = await save.execute('save', input, undefined, undefined, context.execution);
      const attachedPath = String(attachment.structuredContent?.path);
      expect(attachedPath.startsWith(path.join(directory, 'agent', 'po-attachments', 'bound-session'))).toBe(true);
      expect(await fs.readFile(attachedPath, 'utf8')).toBe('hi');
      expect((await fs.stat(attachedPath)).mode & 0o777).toBe(0o600);
      const local = await save.execute(
        'save',
        { ...input, path: 'report.txt' },
        undefined,
        undefined,
        context.execution,
      );
      expect(local.structuredContent?.path).toBe(path.join(directory, 'report.txt'));
      expect(await fs.readFile(path.join(directory, 'report.txt'), 'utf8')).toBe('hi');
      await expect(
        save.execute('save', { ...input, path: 'report.txt' }, undefined, undefined, context.execution),
      ).rejects.toThrow();
      const shared = await share.execute('share', { path: 'report.txt' }, undefined, undefined, context.execution);
      expect(shared.structuredContent).toMatchObject({ expiresAt: 123, maxDownloads: 3 });
      expect(shareFile).toHaveBeenCalledExactlyOnceWith('report.txt', 'share_file');
      lifecycle.abort(new Error('session disposed'));
      await expect(
        share.execute('share', { path: 'report.txt' }, undefined, undefined, context.execution),
      ).rejects.toThrow('session disposed');
      expect(shareFile).toHaveBeenCalledTimes(1);
    } finally {
      await release();
      await root.onDispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('binds the started session tool through its mounted service and lifecycle', async () => {
    let receivedSignal: AbortSignal | undefined;
    const execute = vi.fn((_id: string, _parameters: unknown, signal?: AbortSignal) => {
      receivedSignal = signal;
      return Promise.resolve({ content: [{ type: 'text' as const, text: 'ok' }] });
    });
    const tool = {
      name: 'mcp_use',
      label: 'MCP use',
      description: 'test',
      parameters: {},
      execute,
    } as PoHeadlessTool;
    const lifecycle = new AbortController();
    const { context, get } = contextFor(tool, lifecycle);

    const bound = bindMcpHeadlessTool(context, 'mcp_use');
    await bound.execute('call', {}, undefined, undefined, context.execution);

    expect(get).toHaveBeenCalledWith(MCP_HEADLESS_TOOLS_SERVICE);
    expect(receivedSignal?.aborted).toBe(false);
    lifecycle.abort();
    expect(receivedSignal?.aborted).toBe(true);
  });

  it.each([
    ['is not mounted in the catalog', { get: () => undefined }],
    ['has no catalog at all', undefined],
  ])('binds a placeholder when the tool %s, so the session still wakes', async (_label, catalog) => {
    const lifecycle = new AbortController();
    const context = {
      services: { get: () => catalog as McpHeadlessToolCatalog | undefined },
      signal: lifecycle.signal,
    } as unknown as PoMcpPluginContext;

    const bound = bindMcpHeadlessTool(context, 'mcp_use');

    expect(bound.name).toBe('mcp_use');
    await expect(bound.execute('call-1', {}, undefined, undefined, {} as PoHeadlessExecutionContext)).rejects.toThrow(
      'MCP tool is unavailable: mcp_use',
    );
  });
});
