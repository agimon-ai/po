import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from 'vitest';

import {
  connectAgy,
  deniedPermission,
  type AgyChildProcess,
  type AgyProcessSpawner,
  type AgyProcessSpawnRequest,
} from '../acp.js';
import { spawnNodeAgyProcess } from '../src/bin/acpHost.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function createFakeProcess(options: {
  pid?: number;
  ignoreTerm?: boolean;
  onRequest?: (msg: { id?: number | string; method?: string; params?: Record<string, unknown> }) => unknown;
}) {
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      stderrController = controller;
    },
  });
  const errorListeners: Array<(error: Error & { code?: string }) => void> = [];
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  const signals: Array<'SIGTERM' | 'SIGKILL' | undefined> = [];
  let exited = false;
  let buffer = '';

  const emitExit = (code: number | null, signal: string | null) => {
    if (exited) return;
    exited = true;
    try {
      stdoutController.close();
    } catch {
      // Ignore already-closed stream.
    }
    try {
      stderrController.close();
    } catch {
      // Ignore already-closed stream.
    }
    for (const listener of exitListeners.splice(0)) listener(code, signal);
  };

  const emitError = (error: Error & { code?: string }) => {
    for (const listener of errorListeners) listener(error);
  };

  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
        if (msg.id !== undefined) {
          const result = options.onRequest?.(msg) ?? { protocolVersion: 1, agentCapabilities: {} };
          stdoutController.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`));
        }
      }
    },
  });

  const child: AgyChildProcess = {
    get pid() {
      return options.pid;
    },
    stdin,
    stdout,
    stderr,
    onError(listener) {
      errorListeners.push(listener);
    },
    onceExit(listener) {
      exitListeners.push(listener);
    },
    kill(signal) {
      signals.push(signal);
      if (signal === 'SIGKILL' || !options.ignoreTerm) {
        queueMicrotask(() => emitExit(null, signal ?? 'SIGTERM'));
      }
      return true;
    },
  };

  return {
    child,
    signals,
    emitError,
    emitExit,
    pushStderr(text: string) {
      stderrController.enqueue(encoder.encode(text));
    },
  };
}

describe('acp process injection', () => {
  test('connects over injected Web Streams, handles auth/stderr, and escalates SIGTERM to SIGKILL', async () => {
    const requests: string[] = [];
    let captured: AgyProcessSpawnRequest | undefined;
    const fake = createFakeProcess({
      pid: 4242,
      ignoreTerm: true,
      onRequest(msg) {
        requests.push(msg.method ?? '');
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        return {};
      },
    });
    const spawner: AgyProcessSpawner = (request) => {
      captured = request;
      return fake.child;
    };

    const exits: Error[] = [];
    const conn = await connectAgy(
      { command: 'agy', args: ['--acp'], cwd: '/workspace', env: { FOO: 'bar' }, authMethod: 'oauth' },
      {
        onUpdate() {},
        onPermission: deniedPermission,
        onExit(error) {
          exits.push(error);
        },
      },
      spawner,
    );

    expect(captured).toEqual({ command: 'agy', args: ['--acp'], cwd: '/workspace', env: { FOO: 'bar' } });
    expect(conn.child.pid).toBe(4242);
    expect(requests).toEqual(['initialize', 'authenticate']);

    fake.pushStderr('stderr chunk\n');
    await conn.close(20);

    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(exits).toHaveLength(1);
    expect(exits[0]?.message).toContain('SIGKILL');
  });

  test('wraps ENOENT errors when injected process fails to spawn', async () => {
    const fake = createFakeProcess({ pid: undefined });
    const spawner: AgyProcessSpawner = () => {
      queueMicrotask(() => {
        const error = Object.assign(new Error('spawn missing-agy ENOENT'), { code: 'ENOENT' });
        fake.emitError(error);
      });
      return fake.child;
    };

    const exits: Error[] = [];
    await expect(
      connectAgy(
        { command: 'missing-agy', args: [], cwd: '/workspace', env: {} },
        {
          onUpdate() {},
          onPermission: deniedPermission,
          onExit(error) {
            exits.push(error);
          },
        },
        spawner,
      ),
    ).rejects.toThrow(/Antigravity CLI not found: missing-agy/);
    expect(exits[0]?.message).toContain('Antigravity CLI not found: missing-agy');
  });

  test('spawnNodeAgyProcess matches native child_process spawn and ENOENT semantics', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'agb-acp-'));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));

    const conn = await connectAgy(
      { command: process.execPath, args: [FAKE_AGENT], cwd, env: { ...process.env } },
      { onUpdate() {}, onPermission: deniedPermission, onExit() {} },
      spawnNodeAgyProcess,
    );
    expect(typeof conn.child.pid).toBe('number');
    expect(conn.init.protocolVersion).toBeDefined();
    await conn.close();

    await expect(
      connectAgy(
        { command: 'definitely-not-a-real-agy-binary-xyz', args: [], cwd, env: { ...process.env } },
        { onUpdate() {}, onPermission: deniedPermission, onExit() {} },
        spawnNodeAgyProcess,
      ),
    ).rejects.toThrow(/Antigravity CLI not found: definitely-not-a-real-agy-binary-xyz/);
  });
});
