import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { PoElectronCaptureRequest } from '@agimon-ai/po-core/platform';

const VERSION = 1;
const MAX_ACTIVE_CAPTURES = 4;
const MAX_DIMENSION = 8_192;
const MAX_WAIT_MS = 30_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export type PageCapture = (request: PoElectronCaptureRequest, signal: AbortSignal) => Promise<{ png: string }>;
export type FileReveal = (absolutePath: string, signal: AbortSignal) => Promise<void> | void;

export function parseRevealPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return undefined;
  if (!path.isAbsolute(value) || path.resolve(value) !== value) return undefined;
  return value;
}

const dimension = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_DIMENSION;

/** Only this machine's own pages: a loopback dev server or a built file. */
function pageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = URL.parse(value);
  if (url?.protocol === 'file:' || (url?.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return url.href;
  return undefined;
}

export function parseCaptureRequest(value: unknown): PoElectronCaptureRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const request = value as Record<string, unknown>;
  const url = pageUrl(request.url);
  if (url === undefined || !dimension(request.width) || !dimension(request.height)) return undefined;
  if (typeof request.fullPage !== 'boolean' || typeof request.darkMode !== 'boolean') return undefined;
  if (typeof request.mobile !== 'boolean') return undefined;
  const { waitTime } = request;
  if (typeof waitTime !== 'number' || !Number.isInteger(waitTime) || waitTime < 0 || waitTime > MAX_WAIT_MS)
    return undefined;
  const { width, height, fullPage, darkMode, mobile } = request;
  return { url, width, height, fullPage, darkMode, mobile, waitTime };
}

/** Serves Electron capabilities to one headless server child over its IPC channel, until it exits. */
export function attachElectronBridge(
  child: ChildProcess,
  capture: PageCapture,
  onNotice: (message: string) => void = () => undefined,
  revealFile?: FileReveal,
): void {
  const active = new Map<string, AbortController>();
  const reply = (body: Record<string, unknown>): void => {
    if (child.connected) child.send?.({ version: VERSION, ...body });
  };
  const onMessage = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (typeof message.type !== 'string' || !message.type.startsWith('po:electron:')) return;
    const { requestId } = message;
    if (
      message.version !== VERSION ||
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.length > 128
    )
      return onNotice('rejected an invalid Electron IPC message');
    if (message.type === 'po:electron:hello')
      return reply({
        type: 'po:electron:ready',
        requestId,
        ...(revealFile ? { capabilities: { reveal: true } } : {}),
      });
    if (message.type === 'po:electron:cancel') return active.get(requestId)?.abort();
    if (message.type === 'po:electron:reveal') {
      if (!revealFile)
        return reply({
          type: 'po:electron:response',
          requestId,
          ok: false,
          error: 'File reveal is unavailable.',
        });
      const targetPath = parseRevealPath(message.path);
      if (targetPath === undefined || active.has(requestId))
        return reply({
          type: 'po:electron:response',
          requestId,
          ok: false,
          error: 'Invalid reveal file request.',
        });
      const controller = new AbortController();
      active.set(requestId, controller);
      void fs
        .lstat(targetPath)
        .then((stat) => {
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The file cannot be revealed.');
          return revealFile(targetPath, controller.signal);
        })
        .then(
          () => reply({ type: 'po:electron:response', requestId, ok: true }),
          (error: unknown) =>
            reply({
              type: 'po:electron:response',
              requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
        )
        .finally(() => active.delete(requestId));
      return;
    }
    if (message.type !== 'po:electron:capture') return onNotice('rejected an invalid Electron IPC message');
    const request = parseCaptureRequest(message.request);
    if (request === undefined || active.has(requestId))
      return reply({ type: 'po:electron:response', requestId, ok: false, error: 'Invalid page capture request.' });
    if (active.size >= MAX_ACTIVE_CAPTURES)
      return reply({
        type: 'po:electron:response',
        requestId,
        ok: false,
        error: 'Po Desktop is busy rendering pages.',
      });
    const controller = new AbortController();
    active.set(requestId, controller);
    void capture(request, controller.signal)
      .then(
        ({ png }) => reply({ type: 'po:electron:response', requestId, ok: true, png }),
        (error: unknown) =>
          reply({
            type: 'po:electron:response',
            requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
      .finally(() => active.delete(requestId));
  };
  const detach = (): void => {
    child.off('message', onMessage);
    for (const controller of active.values()) controller.abort();
    active.clear();
  };
  child.on('message', onMessage);
  child.once('exit', detach);
}
