import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { attachElectronBridge, parseCaptureRequest, parseRevealPath } from '../../src/adapters/electronBridge';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeChild extends EventEmitter {
  connected = true;
  readonly sent: Record<string, unknown>[] = [];

  send(message: Record<string, unknown>): boolean {
    this.sent.push(message);
    return true;
  }
}

const request = {
  url: 'http://127.0.0.1:5173/story',
  width: 390,
  height: 844,
  fullPage: false,
  darkMode: true,
  mobile: true,
  waitTime: 100,
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Electron capture requests', () => {
  it('accepts loopback and file pages only', () => {
    expect(parseCaptureRequest(request)).toEqual(request);
    expect(parseCaptureRequest({ ...request, url: 'file:///tmp/out/index.html' })?.url).toBe(
      'file:///tmp/out/index.html',
    );
    for (const url of ['https://example.com/', 'http://example.com/', 'javascript:alert(1)', 'not a url'])
      expect(parseCaptureRequest({ ...request, url })).toBeUndefined();
  });

  it('refuses sizes and waits outside the caps', () => {
    for (const patch of [{ width: 0 }, { height: 10_000 }, { width: 1.5 }, { waitTime: -1 }, { waitTime: 60_000 }])
      expect(parseCaptureRequest({ ...request, ...patch })).toBeUndefined();
    expect(parseCaptureRequest({ ...request, mobile: 'yes' })).toBeUndefined();
  });
});

describe('Electron bridge', () => {
  it('answers hello and returns captures', async () => {
    const child = new FakeChild();
    const capture = vi.fn(async () => ({ png: 'UE5H' }));
    attachElectronBridge(child as never, capture);
    child.emit('message', { type: 'po:electron:hello', version: 1, requestId: 'h' });
    child.emit('message', { type: 'po:electron:capture', version: 1, requestId: 'c', request });
    await settle();
    expect(capture).toHaveBeenCalledWith(request, expect.any(AbortSignal));
    expect(child.sent).toEqual([
      { type: 'po:electron:ready', version: 1, requestId: 'h' },
      { type: 'po:electron:response', version: 1, requestId: 'c', ok: true, png: 'UE5H' },
    ]);
  });

  it('reports a failed capture and an invalid request as errors', async () => {
    const child = new FakeChild();
    attachElectronBridge(child as never, async () => {
      throw new Error('Story failed in the browser: boom');
    });
    child.emit('message', { type: 'po:electron:capture', version: 1, requestId: 'a', request });
    child.emit('message', {
      type: 'po:electron:capture',
      version: 1,
      requestId: 'b',
      request: { ...request, url: 'https://example.com' },
    });
    await settle();
    expect(child.sent).toEqual([
      { type: 'po:electron:response', version: 1, requestId: 'b', ok: false, error: 'Invalid page capture request.' },
      {
        type: 'po:electron:response',
        version: 1,
        requestId: 'a',
        ok: false,
        error: 'Story failed in the browser: boom',
      },
    ]);
  });

  it('aborts captures on cancel and when the child exits', async () => {
    const child = new FakeChild();
    const signals: AbortSignal[] = [];
    attachElectronBridge(child as never, (_request, signal) => {
      signals.push(signal);
      return new Promise(() => undefined);
    });
    child.emit('message', { type: 'po:electron:capture', version: 1, requestId: 'a', request });
    child.emit('message', { type: 'po:electron:capture', version: 1, requestId: 'b', request });
    child.emit('message', { type: 'po:electron:cancel', version: 1, requestId: 'a' });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    child.emit('exit', 0);
    expect(signals[1]!.aborted).toBe(true);
    expect(child.listenerCount('message')).toBe(0);
  });

  it('ignores messages of other channels', () => {
    const child = new FakeChild();
    const onNotice = vi.fn();
    attachElectronBridge(child as never, vi.fn(), onNotice);
    child.emit('message', { type: 'po:computer-use:hello', version: 1, requestId: 'x' });
    expect(child.sent).toEqual([]);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('validates reveal paths strictly', () => {
    expect(parseRevealPath('/tmp/report.md')).toBe('/tmp/report.md');
    for (const invalid of ['', 'relative.md', '/tmp/../etc/passwd', '/tmp/bad\0name', 42, null])
      expect(parseRevealPath(invalid)).toBeUndefined();
  });

  it('advertises reveal capability, refuses non-files/symlinks, and reveals regular files once', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-electron-reveal-')));
    dirs.push(dir);
    const file = path.join(dir, 'report.md');
    const link = path.join(dir, 'alias.md');
    writeFileSync(file, 'hello');
    symlinkSync(file, link);

    const child = new FakeChild();
    const reveal = vi.fn();
    attachElectronBridge(child as never, vi.fn(), vi.fn(), reveal);

    child.emit('message', { type: 'po:electron:hello', version: 1, requestId: 'h' });
    child.emit('message', { type: 'po:electron:reveal', version: 1, requestId: 'bad', path: 'relative.md' });
    child.emit('message', { type: 'po:electron:reveal', version: 1, requestId: 'dir', path: dir });
    child.emit('message', { type: 'po:electron:reveal', version: 1, requestId: 'sym', path: link });
    child.emit('message', { type: 'po:electron:reveal', version: 1, requestId: 'ok', path: file });
    await settle();

    expect(reveal).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledWith(file, expect.any(AbortSignal));
    expect(child.sent).toContainEqual({
      type: 'po:electron:ready',
      version: 1,
      requestId: 'h',
      capabilities: { reveal: true },
    });
    expect(child.sent).toContainEqual({
      type: 'po:electron:response',
      version: 1,
      requestId: 'bad',
      ok: false,
      error: 'Invalid reveal file request.',
    });
    expect(child.sent).toContainEqual({
      type: 'po:electron:response',
      version: 1,
      requestId: 'dir',
      ok: false,
      error: 'The file cannot be revealed.',
    });
    expect(child.sent).toContainEqual({
      type: 'po:electron:response',
      version: 1,
      requestId: 'sym',
      ok: false,
      error: 'The file cannot be revealed.',
    });
    expect(child.sent).toContainEqual({
      type: 'po:electron:response',
      version: 1,
      requestId: 'ok',
      ok: true,
    });
  });
});
