import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertContractSurface } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { apiContracts } from '../src/schemas/apiContracts';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const dirs: string[] = [];
const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Installs the real generated server plugin at one scope and collects what it mounted. */
async function mountedApis(scope: PoServerHostService['scope']): Promise<MountedApi[]> {
  const registered: MountedApi[] = [];
  const host = {
    scope,
    context: { locality: 'local' } as unknown as PoServerHostService['context'],
    registerApi(candidate: MountedApi) {
      registered.push(candidate);
      return { mounted: true, dispose() {} };
    },
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const serverScope = await PoServerScope.open(scope);
  scopes.push(serverScope);
  await serverScope.serve({ host, platform: createNodePlatform() });
  expect(await serverScope.install([serverPlugin])).toEqual([serverPlugin.name]);
  return registered;
}

/**
 * Checks that what the contract promises is what the server plugin serves.
 *
 * This package shipped a four-route contract, a tested Hono app and no mount at
 * all, and every test it had agreed with itself. Nothing compared the two
 * halves until this did.
 */
describe('the declared API surface', () => {
  it('mounts every route the contract declares at session scope', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-surface-'));
    dirs.push(cwd);

    await expect(
      assertContractSurface({
        contract: apiContracts,
        scope: 'session',
        apis: await mountedApis('session'),
        mount: { sessionId: 's1', cwd },
        // Both write routes refuse an unrecorded file with a 404 before they
        // reach anything else, and a 404 is what this assertion reads as
        // "no handler". Naming a recorded path is not possible without a
        // timeline, so they are probed for a refusal the route owns instead.
        probe: {
          'files.save': { body: '{}', headers: { 'content-type': 'application/json' } },
        },
      }),
    ).resolves.toBeUndefined();
  });

  it('mounts no session API at global scope', async () => {
    await expect(
      assertContractSurface({ contract: apiContracts, scope: 'host', apis: await mountedApis('host') }),
    ).resolves.toBeUndefined();
  });
});

it('reads native file export bytes on the package raw route with exact Range and version checks', async () => {
  const { bindNativeApiTransport, bindSessionApiWorkspace } = await import('@agimon-ai/po-core/web');
  const { prepareFileSave } = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/filesApi.native');
  bindSessionApiWorkspace(() => 'owner');
  const transport = vi.fn();
  bindNativeApiTransport(transport);
  try {
    const signal = new AbortController().signal;
    transport.mockResolvedValueOnce(
      new Response(new Uint8Array(1), {
        status: 206,
        headers: { 'content-range': 'bytes 0-0/6291457', etag: '"v1"', 'content-type': 'application/octet-stream' },
      }),
    );
    const save = await prepareFileSave('s1', 'folder/bundle.bin', signal);
    expect(save.size).toBe(6291457);
    expect(save.name).toBe('bundle.bin');
    transport.mockResolvedValueOnce(
      new Response(new Uint8Array([7, 8]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-1/6291457', etag: '"v1"' },
      }),
    );
    expect(await save.read(0, 2, signal)).toEqual(new Uint8Array([7, 8]));
    expect(transport.mock.calls.at(-1)?.[0]).toBe('/api/workspaces/owner/sessions/s1/file?path=folder%2Fbundle.bin');
    expect(transport.mock.calls.at(-1)?.[1].headers).toEqual({ Range: 'bytes=0-1', 'If-Match': '"v1"' });
    transport.mockResolvedValueOnce(new Response(null, { status: 412 }));
    await expect(save.read(2, 1, signal)).rejects.toThrow();
    transport.mockResolvedValueOnce(
      new Response(null, { status: 416, headers: { 'content-range': 'bytes */0', etag: '"empty"' } }),
    );
    expect((await prepareFileSave('s1', 'empty.bin', signal)).size).toBe(0);
  } finally {
    bindNativeApiTransport(undefined);
  }
});

it('localizes native download errors without changing cancellation or range validation', async () => {
  const { bindNativeApiTransport, bindSessionApiWorkspace, registerLocaleCatalog, resetLocaleForTests, setLocale } =
    await import('@agimon-ai/po-core/web');
  const { prepareFileSave } = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/filesApi.native');
  bindSessionApiWorkspace(() => 'owner');
  const transport = vi.fn();
  bindNativeApiTransport(transport);
  registerLocaleCatalog('zh-CN', {
    'fileEdit.error.cancelled': '下载已取消。',
    'fileEdit.error.validator': '文件没有版本校验标识。',
  });
  try {
    for (const locale of ['en', 'zh-CN', 'en']) {
      setLocale(locale);
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(prepareFileSave('s1', 'folder/file.bin', cancelled.signal)).rejects.toThrow(
        locale === 'zh-CN' ? '下载已取消。' : 'Download cancelled.',
      );
      transport.mockResolvedValueOnce(
        new Response(new Uint8Array(1), { status: 206, headers: { 'content-range': 'bytes 0-0/2' } }),
      );
      await expect(prepareFileSave('s1', 'folder/file.bin', new AbortController().signal)).rejects.toThrow(
        locale === 'zh-CN' ? '文件没有版本校验标识。' : 'The file has no version validator.',
      );
    }
  } finally {
    bindNativeApiTransport(undefined);
    resetLocaleForTests();
  }
});
