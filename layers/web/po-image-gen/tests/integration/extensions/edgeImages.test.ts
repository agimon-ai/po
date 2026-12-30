import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { SESSION_IMAGE_ARTIFACTS_CONTRACT, type SessionImageArtifacts } from '../../../src/exports/portable';
import { sessionImages } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/sessionImages.edge';

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
const image = {
  name: 'image-00000000-0000-0000-0000-000000000000.png',
  size: bytes.length,
  width: 1,
  height: 1,
  mimeType: 'image/png' as const,
};
const context = {
  sessionId: 's',
  session: {
    contextMessages: async () => [{ role: 'user', content: [{ type: 'image', data, mimeType: 'image/png' }] }],
  },
} as unknown as PoHeadlessExecutionContext;
async function fixture() {
  const generate = vi.fn(async () => image);
  const download = vi.fn(async () => bytes);
  const list = vi.fn(async () => [{ ...image, createdAt: '2026-01-01T00:00:00Z', toolCallId: 'call' }]);
  const resolve = vi.fn((): SessionImageArtifacts | undefined => ({ generate, download, list }));
  const lifetime = new AbortController();
  const { tool, api } = await Effect.runPromise(
    sessionImages('s', lifetime.signal).pipe(
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
        resolve,
      } as unknown as typeof PO_SERVER_SCOPE_CONTRACT.Service),
    ),
  );
  return { tool, api, resolve, generate, list, download, lifetime };
}

it('generates and edits through the active session binding, without recording original bytes', async () => {
  const { tool, resolve, generate, lifetime } = await fixture();
  for (const count of [undefined, 1]) {
    const result = await tool.execute(
      'call',
      { prompt: 'tree', num_last_images_to_include: count },
      undefined,
      undefined,
      context,
    );
    expect(resolve).toHaveBeenCalledWith(SESSION_IMAGE_ARTIFACTS_CONTRACT);
    expect(generate).toHaveBeenLastCalledWith(
      expect.objectContaining({ correlationId: 'call', images: count ? [{ data, mimeType: 'image/png' }] : [] }),
      lifetime.signal,
    );
    expect(result.details).toEqual({ savedPath: image.name });
    expect(JSON.stringify(result)).not.toContain(data);
  }
});
it('rejects cross-session invocation, local references and cancelled work before generation', async () => {
  const { tool, generate, lifetime } = await fixture();
  await expect(
    tool.execute('call', { prompt: 'tree' }, undefined, undefined, { ...context, sessionId: 'other' }),
  ).rejects.toThrow('session');
  await expect(
    tool.execute('call', { prompt: 'tree', referenced_image_paths: ['/local'] }, undefined, undefined, context),
  ).rejects.toThrow('local');
  lifetime.abort();
  await expect(tool.execute('call', { prompt: 'tree' }, undefined, undefined, context)).rejects.toThrow();
  expect(generate).not.toHaveBeenCalled();
});
it('lists and downloads by session identity, with no promotion or path selectors', async () => {
  const { api, download, list } = await fixture();
  const mount = { scope: 'session' as const, sessionId: 's', onNotice() {} };
  expect(() => api.start({ ...mount, sessionId: 'other' })).toThrow('session');
  const handler = api.start(mount);
  const get = (path: string, method = 'GET') =>
    handler.fetch(new Request('https://fixture.invalid/' + path, { method }));
  expect((await get('promote', 'POST')).status).toBe(405);
  expect((await get('artifact?toolCallId=call&sessionId=other')).status).toBe(400);
  expect((await get('artifact?id=../outside')).status).toBe(404);
  expect(download).not.toHaveBeenCalled();
  const id = image.name.slice(6, -4);
  expect(await (await get('artifacts')).json()).toMatchObject({ sessionId: 's', items: [{ id }] });
  expect(await (await get('artifact?toolCallId=call')).json()).toMatchObject({ id, data });
  expect(await (await get('artifact?id=' + id + '&offset=0&count=3')).json()).toMatchObject({
    id,
    data: data.slice(0, 4),
  });
  expect(download).toHaveBeenCalledWith(image.name);
  list.mockRejectedValueOnce(new Error('private'));
  expect((await get('artifact?id=' + id)).status).toBe(404);
  handler.close();
});

it('fails closed on a removed binding, invalid attachment or private storage error', async () => {
  const { tool, resolve, generate } = await fixture();
  const execute = () => tool.execute('call', { prompt: 'tree' }, undefined, undefined, context);
  resolve.mockReturnValueOnce(undefined);
  expect(await execute()).toMatchObject({
    isError: true,
    details: { authFailure: { kind: 'capability_unavailable' } },
  });
  const invalid = {
    ...context,
    session: {
      ...context.session,
      contextMessages: async () => [
        { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'broken' }] },
      ],
    },
  };
  await expect(
    tool.execute('call', { prompt: 'edit', num_last_images_to_include: 1 }, undefined, undefined, invalid),
  ).rejects.toThrow('PNG');
  expect(generate).not.toHaveBeenCalled();
  generate.mockRejectedValueOnce(new Error('private bucket detail'));
  await expect(execute()).rejects.toThrow('Image generation or session storage failed.');
});
