import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { createElectronBinding } from '../../src/builders/server/electronBinding';

interface WireMessage {
  type: string;
  version: number;
  requestId: string;
  request?: { url: string };
  path?: string;
}

class DesktopPeer extends EventEmitter {
  connected = true;
  /** Desktop's server child runs on the Electron binary with ELECTRON_RUN_AS_NODE. */
  versions: Record<string, string> = { electron: '44.7.0' };
  answersHello = true;
  capabilities?: Record<string, unknown>;
  /** Leaves captures unanswered, so cancellation can be observed. */
  hold = false;
  readonly sent: WireMessage[] = [];

  send(message: WireMessage, callback?: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => {
      if (message.type === 'po:electron:hello' && this.answersHello)
        this.emit('message', {
          type: 'po:electron:ready',
          version: 1,
          requestId: message.requestId,
          ...(this.capabilities ? { capabilities: this.capabilities } : {}),
        });
      if (message.type === 'po:electron:capture' && !this.hold) {
        const ok = !message.request?.url.includes('boom');
        this.emit('message', {
          type: 'po:electron:response',
          version: 1,
          requestId: message.requestId,
          ok,
          ...(ok ? { png: 'UE5H' } : { error: 'Story failed in the browser: boom' }),
        });
      }
      if (message.type === 'po:electron:reveal' && !this.hold) {
        const ok = !message.path?.includes('missing');
        this.emit('message', {
          type: 'po:electron:response',
          version: 1,
          requestId: message.requestId,
          ok,
          ...(ok ? {} : { error: 'The file cannot be revealed.' }),
        });
      }
      callback?.(null);
    });
    return true;
  }
}

const request = {
  url: 'http://127.0.0.1:5173/story',
  width: 390,
  height: 844,
  fullPage: false,
  darkMode: false,
  mobile: true,
  waitTime: 0,
};

describe('Desktop Electron binding', () => {
  it('is absent without an IPC channel', async () => {
    const peer = new DesktopPeer();
    peer.connected = false;
    await expect(createElectronBinding(peer as never)).resolves.toBeUndefined();
  });

  it('never says hello to an IPC parent that is not Electron', async () => {
    const peer = new DesktopPeer();
    peer.versions = {};
    await expect(createElectronBinding(peer as never)).resolves.toBeUndefined();
    expect(peer.sent).toEqual([]);
  });

  it('is absent when the other end never answers hello', async () => {
    const peer = new DesktopPeer();
    peer.answersHello = false;
    await expect(createElectronBinding(peer as never)).resolves.toBeUndefined();
    expect(peer.listenerCount('message')).toBe(0);
  });

  it('captures pages and passes Desktop errors through', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);
    await expect(electron!.capturePage(request)).resolves.toEqual({ png: 'UE5H' });
    await expect(electron!.capturePage({ ...request, url: `${request.url}?boom` })).rejects.toThrow(
      'Story failed in the browser: boom',
    );
  });

  it('sends a cancel when the caller aborts', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);
    peer.hold = true;
    const controller = new AbortController();
    const capture = electron!.capturePage(request, controller.signal);
    controller.abort();
    await expect(capture).rejects.toThrow('cancelled');
    const sent = peer.sent.find((message) => message.type === 'po:electron:capture')!;
    expect(peer.sent).toContainEqual({ type: 'po:electron:cancel', version: 1, requestId: sent.requestId });
  });

  it('fails pending captures when Desktop disconnects', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);
    peer.hold = true;
    const capture = electron!.capturePage(request);
    await Promise.resolve();
    peer.connected = false;
    peer.emit('disconnect');
    await expect(capture).rejects.toThrow('disconnected');
  });

  it('leaves revealFile undefined for older Desktop handshakes without capabilities.reveal', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);
    expect(electron).toBeDefined();
    expect(electron!.revealFile).toBeUndefined();
    await expect(electron!.capturePage(request)).resolves.toEqual({ png: 'UE5H' });
  });

  it('exposes revealFile when capabilities.reveal is advertised and forwards errors', async () => {
    const peer = new DesktopPeer();
    peer.capabilities = { reveal: true };
    const electron = await createElectronBinding(peer as never);
    expect(electron?.revealFile).toBeTypeOf('function');
    await expect(electron!.revealFile!('/tmp/report.md')).resolves.toBeUndefined();
    expect(peer.sent).toContainEqual(
      expect.objectContaining({ type: 'po:electron:reveal', version: 1, path: '/tmp/report.md' }),
    );
    await expect(electron!.revealFile!('/tmp/missing.md')).rejects.toThrow('The file cannot be revealed.');
  });

  it('ignores malformed IPC messages and non-object capabilities', async () => {
    const peer = new DesktopPeer();
    peer.capabilities = ['reveal'] as unknown as Record<string, unknown>;
    const electron = await createElectronBinding(peer as never);
    expect(electron?.revealFile).toBeUndefined();

    peer.hold = true;
    const controller = new AbortController();
    const capture = electron!.capturePage(request, controller.signal);
    const sent = peer.sent.find((message) => message.type === 'po:electron:capture')!;
    peer.emit('message', null);
    peer.emit('message', []);
    peer.emit('message', { type: 'po:electron:response', version: 2, requestId: sent.requestId, ok: true, png: 'bad' });
    peer.emit('message', { type: 'po:electron:other', version: 1, requestId: sent.requestId, ok: true, png: 'bad' });
    peer.emit('message', { type: 'po:electron:response', version: 1, requestId: 'unknown', ok: true, png: 'bad' });
    controller.abort();
    await expect(capture).rejects.toThrow('cancelled');
  });

  it('forwards synchronous send throws and async send errors', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);

    peer.send = (() => {
      throw new Error('pipe broken');
    }) as DesktopPeer['send'];
    await expect(electron!.capturePage(request)).rejects.toThrow('pipe broken');

    peer.send = ((_message: WireMessage, callback?: (error: Error | null) => void) => {
      queueMicrotask(() => callback?.(new Error('write failed')));
      return true;
    }) as DesktopPeer['send'];
    await expect(electron!.capturePage(request)).rejects.toThrow('write failed');
  });

  it('uses default error messages when Desktop omits a string error', async () => {
    const peer = new DesktopPeer();
    peer.capabilities = { reveal: true };
    const electron = await createElectronBinding(peer as never);

    const originalSend = peer.send.bind(peer);
    peer.send = ((message: WireMessage, callback?: (error: Error | null) => void) => {
      if (message.type === 'po:electron:capture' || message.type === 'po:electron:reveal') {
        queueMicrotask(() => {
          peer.emit('message', { type: 'po:electron:response', version: 1, requestId: message.requestId, ok: false });
          callback?.(null);
        });
        return true;
      }
      return originalSend(message, callback);
    }) as DesktopPeer['send'];

    await expect(electron!.capturePage(request)).rejects.toThrow('Po Desktop page capture failed.');
    await expect(electron!.revealFile!('/tmp/file.md')).rejects.toThrow('Po Desktop reveal failed.');
  });

  it('rejects new requests when the pending limit is reached or after disconnect', async () => {
    const peer = new DesktopPeer();
    const electron = await createElectronBinding(peer as never);
    peer.hold = true;

    const controller = new AbortController();
    const inflight = Array.from({ length: 8 }, () => electron!.capturePage(request, controller.signal));
    await expect(electron!.capturePage(request)).rejects.toThrow('busy rendering pages');

    controller.abort();
    await Promise.allSettled(inflight);

    peer.connected = false;
    peer.emit('disconnect');
    await expect(electron!.capturePage(request)).rejects.toThrow('disconnected');
  });
});
