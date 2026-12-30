import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { getBundlerServiceFromConfig, type BaseBundlerService } from '@agimon-ai/po-style-system-tooling';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPreviewApi, createStyleSystemApi } from '../../src/services/previewApi';
import { RenderImagesStore } from '../../src/services/renderImages';
import type { StoryPreviewService } from '../../src/services/storyPreview/standalone';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import type { StoredReview } from '../../src/services/storyReviewState/type';
import { createNodeStoryPreviewService, nodeStyleSystemHost } from '../helpers/nodeHost';

vi.mock('@agimon-ai/po-style-system-tooling', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-style-system-tooling')>()),
  getBundlerServiceFromConfig: vi.fn(),
}));

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-api-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('story preview API', () => {
  it('validates catalog requests and returns metadata without building', async () => {
    const app = createPreviewApi(createNodeStoryPreviewService(root));
    for (const body of ['{', 'null', '[]', '{"refresh":"yes"}', '{"path":"../outside"}']) {
      expect(
        (
          await app.request('/catalog', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          })
        ).status,
      ).toBe(400);
    }
    const response = await app.request('/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ projects: [], components: [], diagnostics: [], truncated: false });
  });

  it('rejects malformed JSON without invoking the bundler', async () => {
    const response = await createPreviewApi(createNodeStoryPreviewService(root)).request('/build', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'The preview request body is not JSON.' });
  });

  it('requires exact story preview coordinates', async () => {
    const response = await createPreviewApi(createNodeStoryPreviewService(root)).request('/build', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appPath: '.', storyPath: 'Button.stories.tsx' }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'A preview requires appPath, storyPath, and an exact storyExport.',
    });
  });
  it('rejects a preview whose final HTML read settles after its mount starts closing', async () => {
    const storyPath = 'Button.stories.tsx';
    const artifact = path.join(root, '.tmp', 'dist-test');
    const htmlPath = path.join(artifact, 'index.html');
    fs.writeFileSync(path.join(root, storyPath), "export default { title: 'Button' }; export const Primary = {};");
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(htmlPath, '<!doctype html>');
    vi.mocked(getBundlerServiceFromConfig).mockResolvedValueOnce({
      prerenderComponent: vi.fn().mockResolvedValue({ htmlFilePath: htmlPath }),
    } as unknown as BaseBundlerService);
    const files = createNodePlatform().env(root);
    const open = files.openBinaryReader.bind(files);
    let entered!: () => void;
    let unblock!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    vi.spyOn(files, 'openBinaryReader').mockImplementation(async (...args) => {
      const result = await open(...args);
      if (args[0] === htmlPath && result.ok) {
        const read = result.value.read.bind(result.value);
        vi.spyOn(result.value, 'read').mockImplementation(async (...readArgs) => {
          const bytes = await read(...readArgs);
          entered();
          await release;
          return bytes;
        });
      }
      return result;
    });
    const mount = createStyleSystemApi(() => files, undefined, undefined, undefined, {
      host: nodeStyleSystemHost,
    }).start({
      scope: 'session',
      sessionId: 'owner',
      workspaceRoot: root,
      environment: { [PO_SESSION_TEMP_DIR]: root },
      onNotice: vi.fn(),
    });
    const send = (url: string, body: unknown) =>
      mount.fetch(
        new Request(`http://po.test${url}`, { method: 'POST', body: JSON.stringify(body) }) as Parameters<
          typeof mount.fetch
        >[0],
      );
    const body = { appPath: '.', storyPath, storyExport: 'Primary' };
    const pending = send('/build', body);
    let closing: Promise<unknown> | undefined;
    let closed = false;
    let closedBeforeRead = false;
    try {
      await Promise.race([
        reading,
        Promise.resolve(pending).then((response) => {
          throw new Error(`Build finished before the HTML barrier (HTTP ${response.status})`);
        }),
      ]);
      closing = Promise.resolve(mount.close?.());
      void closing.then(() => {
        closed = true;
      });
      await Promise.resolve();
      closedBeforeRead = closed;
    } finally {
      unblock();
      await (closing ?? mount.close?.());
    }
    const result = await pending;
    const payload = await result.json();
    expect(result.status).toBe(400);
    expect(payload).not.toHaveProperty('handle');
    expect(closedBeforeRead).toBe(false);
    expect(fs.existsSync(artifact)).toBe(false);
    expect((await send('/build', body)).status).toBe(400);
    expect(getBundlerServiceFromConfig).toHaveBeenCalledTimes(1);
  });

  it('combines request and mount cancellation at every rendering route', async () => {
    const body = JSON.stringify({ appPath: '.', storyPath: 'Button.stories.tsx', storyExport: 'Primary' });
    for (const [url, method, requestBody, signalIndex] of [
      ['/build', 'POST', body, 1],
      ['/image', 'POST', body, 1],
      ['/renders', 'GET', undefined, 2],
      ['/render?id=saved', 'GET', undefined, 1],
      ['/render/promote', 'POST', '{"id":"saved"}', 1],
    ] as const) {
      for (const abortMount of [false, true]) {
        const call = vi.fn((..._args: unknown[]) => ({}));
        const request = new AbortController();
        const lifetime = new AbortController();
        const app = createPreviewApi(
          { build: call, exportImage: call } as unknown as StoryPreviewService,
          { list: call, read: call, promote: call } as unknown as RenderImagesStore,
          lifetime.signal,
        );
        const response = await app.request(url, { method, body: requestBody, signal: request.signal });
        expect(response.status).toBe(200);
        const signal = call.mock.calls[0]?.[signalIndex] as AbortSignal;
        expect(signal.aborted).toBe(false);
        (abortMount ? lifetime : request).abort();
        expect(signal.aborted).toBe(true);
      }
    }
  });

  it('rehydrates only verified parent renders for the mounted checkout after temp cleanup', async () => {
    const files = createNodePlatform().env(root);
    const sessionId = 'owner';
    const temporaryDirectory = path.join(root, 'temp');
    fs.mkdirSync(temporaryDirectory);
    const artifactRoot = async () => root;
    const signal = new AbortController().signal;
    const store = new RenderImagesStore({ fs: files, path, sessionId, temporaryDirectory, artifactRoot });
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXYAAAAASUVORK5CYII=';
    const digest = sha256(Buffer.from(data, 'base64'));
    const capture = await store.saveEvidence(
      { componentName: 'Button', appPath: '.' },
      [{ data, mimeType: 'image/png' }],
      {
        checkoutRoot: root,
        sourceProjectPath: '.',
        renderHostPath: '.',
        storyPath: 'Button.stories.tsx',
        storyExport: 'Primary',
        componentTitle: 'Button',
        resolvedColorScheme: 'light',
        viewport: { width: 1, height: 1 },
        capturePolicy: 'off',
        interactionCoverage: 'unsupported',
        incompleteEvidence: [],
        fixtureArgsDigest: 'args',
        renderContextFingerprint: 'context',
        frameManifest: [{ frameId: 'rest', path: '', sha256: digest }],
      },
      signal,
    );
    const id = capture.artifact.id;
    const state = () =>
      createStoryReviewState<StoredReview & { capturedAt: number }>({
        fs: files,
        path,
        sessionId,
        piAgentDirectory: root,
      });
    const row = {
      artifactId: id,
      reviewId: 'first',
      status: 'rendered',
      capturedAt: Date.now(),
      provenance: capture.provenance!,
    };
    await state().put(row);
    await state().put({ ...row, reviewId: 'rerun' });
    const [foreign] = await store.save(
      { componentName: 'Foreign', appPath: '.' },
      [{ data, mimeType: 'image/png' }],
      signal,
    );
    await state().put({
      ...row,
      reviewId: 'foreign',
      artifactId: foreign!.id,
      provenance: { ...row.provenance, checkoutRoot: root + '/child' },
    });
    const session = { sessionId, root, state: state() };
    const api = createStyleSystemApi(
      () => files,
      artifactRoot,
      undefined,
      () => session,
      { host: nodeStyleSystemHost },
    );
    const start = () =>
      api.start({
        scope: 'session',
        sessionId,
        workspaceRoot: root,
        environment: { [PO_SESSION_TEMP_DIR]: temporaryDirectory },
        onNotice: vi.fn(),
      });
    let mount = start();
    const send = async (url: string, init?: RequestInit) =>
      mount.fetch(new Request('http://po.test' + url, init) as Parameters<typeof mount.fetch>[0]);
    const read = '/render?id=' + id;
    const promote = () => send('/render/promote', { method: 'POST', body: JSON.stringify({ id }) });
    expect(await (await send('/renders')).json()).toMatchObject({ items: [{ id }], nextCursor: null });
    expect((await send('/render?id=' + foreign!.id)).status).toBe(404);
    expect((await send('/render/promote', { method: 'POST', body: JSON.stringify({ id: foreign!.id }) })).status).toBe(
      404,
    );
    session.sessionId = 'other';
    expect((await send(read)).status).toBe(404);
    session.sessionId = sessionId;
    session.root = root + '/other';
    expect((await send(read)).status).toBe(404);
    session.root = root;
    mount.close?.();
    fs.rmSync(temporaryDirectory, { recursive: true });
    mount = start();
    expect(await (await send('/renders')).json()).toMatchObject({
      items: [{ id, evidenceState: 'durable', width: 1, height: 1 }],
      nextCursor: null,
    });
    expect(await (await send(read)).json()).toMatchObject({ id, data });
    expect(await (await send(read + '&offset=0&count=3')).json()).toMatchObject({
      data: data.slice(0, 4),
      sourceSha256: digest,
    });
    expect(await (await promote()).json()).toEqual({ sessionId, path: capture.artifact.path });
    const file = path.join(root, capture.artifact.path!.slice('artifact:'.length));
    const changed = Buffer.from(data, 'base64');
    changed[28] = 42;
    fs.writeFileSync(file, changed);
    expect(await (await send('/renders')).json()).toMatchObject({ items: [] });
    expect((await send(read)).status).toBe(400);
    expect((await promote()).status).toBe(400);
    fs.unlinkSync(file);
    fs.writeFileSync(root + '/other.png', Buffer.from(data, 'base64'));
    fs.symlinkSync(root + '/other.png', file);
    expect((await send(read)).status).toBe(400);
    mount.close?.();
  });

  it('serves saved screenshots without rebuilding and rejects request-selected roots or sessions', async () => {
    const list = vi.fn(async () => ({ sessionId: 'owner', items: [], nextCursor: null }));
    const read = vi.fn(async () => ({ sessionId: 'owner', id: 'saved', data: 'PNG', mimeType: 'image/png' }));
    const build = vi.fn();
    const app = createPreviewApi(
      { build } as unknown as StoryPreviewService,
      { list, read } as unknown as RenderImagesStore,
    );
    expect(await (await app.request('/renders?limit=6&cursor=0')).json()).toEqual({
      sessionId: 'owner',
      items: [],
      nextCursor: null,
    });
    expect(list).toHaveBeenCalledWith(6, '0', expect.any(AbortSignal));
    expect(await (await app.request('/render?id=saved')).json()).toMatchObject({ sessionId: 'owner', id: 'saved' });
    expect(build).not.toHaveBeenCalled();
    for (const url of [
      '/renders?root=/outside',
      '/renders?sessionId=other',
      '/renders?limit=-1',
      '/render?id=saved&sessionId=other',
    ]) {
      expect((await app.request(url)).status).toBe(400);
    }
    expect(list).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('promotes only an ID through owner storage and rejects caller paths or session selection', async () => {
    const promote = vi.fn(async () => ({ sessionId: 'owner', path: 'artifact:style-system-renders/capture.png' }));
    const app = createPreviewApi(createNodeStoryPreviewService(root), { promote } as unknown as RenderImagesStore);
    for (const body of [
      '{',
      'null',
      '[]',
      '{}',
      '{"id":1}',
      '{"id":"capture","sessionId":"other"}',
      '{"id":"capture","path":"/outside"}',
    ]) {
      expect((await app.request('/render/promote', { method: 'POST', body })).status).toBe(400);
    }
    expect(
      (await app.request('/render/promote?sessionId=other', { method: 'POST', body: '{"id":"capture"}' })).status,
    ).toBe(400);
    expect(promote).not.toHaveBeenCalled();
    const response = await app.request('/render/promote', { method: 'POST', body: '{"id":"capture"}' });
    expect(await response.json()).toEqual({ sessionId: 'owner', path: 'artifact:style-system-renders/capture.png' });
    expect(promote).toHaveBeenCalledExactlyOnceWith('capture', expect.any(AbortSignal));
  });

  it('refuses non-session mounts and explicitly reports missing screenshot storage', async () => {
    expect(() => createStyleSystemApi().start({ scope: 'workspace', workspaceRoot: root, onNotice: vi.fn() })).toThrow(
      'session',
    );
    expect(() => createStyleSystemApi().start({ scope: 'session', workspaceRoot: root, onNotice: vi.fn() })).toThrow(
      'session',
    );
    expect((await createPreviewApi(createNodeStoryPreviewService(root)).request('/renders')).status).toBe(503);
  });
});
