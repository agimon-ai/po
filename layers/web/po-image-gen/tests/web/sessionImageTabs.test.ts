import { t } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const promoteImage = vi.hoisted(() => vi.fn());
const readImage = vi.hoisted(() => vi.fn());
vi.mock('../../generated/client', () => ({ api: { session: () => ({ readImage, promoteImage }) } }));

import { resolveTranscriptImage as resolveImage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/sessionImagesApi';

const resolveTranscriptImage = (
  sessionId: string,
  toolCallId: string,
  src: string,
  signal: AbortSignal,
  inlineOnly = false,
) => resolveImage(sessionId, toolCallId, src, signal, t, inlineOnly);

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6cZkAAAAASUVORK5CYII=';
const src = `data:image/png;base64,${png}`;
const artifact = {
  id: 'safe-call',
  sessionId: 'session-one',
  data: png,
  mimeType: 'image/png',
  originalPath: '/home/generated_images/session-one/safe-call.png',
  sourceSha256: 'a'.repeat(64),
  createdAt: '2026-10-01T00:00:00Z',
  byteLength: 68,
};

beforeEach(() => {
  readImage.mockReset();
  promoteImage.mockReset();
});

describe('transcript image resolution', () => {
  it('resolves raw calls to the same saved artifact identity used by the gallery', async () => {
    readImage.mockResolvedValue({ ok: true, data: artifact });
    const signal = new AbortController().signal;
    const image = await resolveTranscriptImage('session-one', 'unsafe/call', src, signal);
    expect(readImage).toHaveBeenCalledWith({ query: { toolCallId: 'unsafe/call' }, signal });
    expect(image).toEqual({ id: artifact.id, artifact });
  });
  it('allows bounded inline-only previews only for missing saved artifacts', async () => {
    readImage.mockResolvedValue({ ok: false, status: 404, error: 'Missing image.' });
    expect(await resolveTranscriptImage('session-one', 'unsaved-call', src, new AbortController().signal)).toEqual({
      id: 'inline-unsaved-call',
      inlineData: png,
    });
    await expect(
      resolveTranscriptImage(
        'session-one',
        'unsaved-call',
        'https://example.com/image.png',
        new AbortController().signal,
      ),
    ).rejects.toThrow('valid bounded PNG');
    readImage.mockResolvedValue({ ok: false, status: 500, error: 'Image service failed.' });
    await expect(
      resolveTranscriptImage('session-one', 'unsaved-call', src, new AbortController().signal),
    ).rejects.toThrow('Image service failed.');
  });
  it('does not resolve a colliding saved artifact when the result reports a save failure', async () => {
    readImage.mockResolvedValue({ ok: true, data: { ...artifact, id: 'a_b' } });
    expect(await resolveTranscriptImage('session-one', 'a/b', src, new AbortController().signal, true)).toEqual({
      id: 'inline-a/b',
      inlineData: png,
    });
    expect(readImage).not.toHaveBeenCalled();
    await expect(
      resolveTranscriptImage('session-one', 'a/b', 'data:image/png;base64,cG5n', new AbortController().signal, true),
    ).rejects.toThrow('valid bounded PNG');
  });
  it('rejects cross-session artifacts and aborted results', async () => {
    readImage.mockResolvedValue({ ok: true, data: { ...artifact, sessionId: 'session-two' } });
    await expect(resolveTranscriptImage('session-one', 'safe-call', src, new AbortController().signal)).rejects.toThrow(
      'another session',
    );
    readImage.mockResolvedValue({ ok: true, data: artifact });
    const controller = new AbortController();
    controller.abort();
    await expect(resolveTranscriptImage('session-one', 'safe-call', src, controller.signal)).rejects.toThrow();
  });
});

describe('Author image navigation', () => {
  it('copies only an ID and validates the returned owner and artifact path before creating a tab', async () => {
    const { promotedImageTab } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/authorSourceAction');
    const createTab = vi.fn(() => ({ id: 'author', label: 'Author', panel: () => null }));
    const author = { version: 1 as const, createTab };
    const signal = new AbortController().signal;
    const path = 'artifact:generated-images/safe-call-abc.png';
    promoteImage.mockResolvedValue({ ok: true, data: { sessionId: 'session-one', path } });
    await promotedImageTab(author, 'session-one', 'safe-call', signal, t);
    expect(promoteImage).toHaveBeenCalledWith({ body: { id: 'safe-call' }, signal });
    expect(createTab).toHaveBeenCalledWith({ sessionId: 'session-one', path });
    createTab.mockClear();
    for (const data of [
      { sessionId: 'session-two', path },
      { sessionId: 'session-one', path: '/temp/images/a.png' },
      { sessionId: 'session-one', path: 'artifact:generated-images/../a.png' },
      { sessionId: 'session-one', path: 'artifact:other/a.png' },
    ]) {
      promoteImage.mockResolvedValue({ ok: true, data });
      await expect(promotedImageTab(author, 'session-one', 'safe-call', signal, t)).rejects.toThrow('Invalid');
    }
    expect(createTab).not.toHaveBeenCalled();
    promoteImage.mockResolvedValue({ ok: false, error: 'Copy failed' });
    await expect(promotedImageTab(author, 'session-one', 'safe-call', signal, t)).rejects.toThrow('Copy failed');
    const controller = new AbortController();
    promoteImage.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, data: { sessionId: 'session-one', path } };
    });
    await expect(promotedImageTab(author, 'session-one', 'safe-call', controller.signal, t)).rejects.toThrow();
    expect(createTab).not.toHaveBeenCalled();
  });

  it('resolves only the optional supported Author slot before promotion', async () => {
    const { authorSourceAction, authorSourceActionSlot } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/authorSourceAction');
    const createTab = vi.fn();
    expect(authorSourceActionSlot.parse({ version: 1, createTab })).toEqual({ version: 1, createTab });
    expect(authorSourceActionSlot.parse({ version: 2, createTab })).toBeNull();
    expect(authorSourceActionSlot.parse({ version: 1, createTab: 'invalid' })).toBeNull();
    const props = {
      sessionId: 'session-one',
      slotData: () => [],
    } as unknown as import('@agimon-ai/po-core/web').WebPluginSlotProps;
    expect(authorSourceAction(props)).toBeUndefined();
    expect(promoteImage).not.toHaveBeenCalled();
  });
});
