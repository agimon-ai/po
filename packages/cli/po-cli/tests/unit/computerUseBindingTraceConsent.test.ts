import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

const importStop = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ stopped: true })));
vi.mock('../../src/builders/server/computerUseRecordings', () => ({
  ComputerUseRecordingStore: class {
    importStop = importStop;
    read = vi.fn();
    forgetSession = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
  },
}));

import { createComputerUseBinding } from '../../src/builders/server/computerUseBinding';

class DesktopPeer extends EventEmitter {
  connected = true;
  versions = { electron: '44.7.0' };
  send(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean {
    queueMicrotask(() => {
      if (message.type === 'po:computer-use:hello')
        this.emit('message', { ...message, type: 'po:computer-use:ready', token: 'a'.repeat(64), enabled: true });
      else if (message.type === 'po:computer-use:request')
        this.emit('message', {
          ...message,
          type: 'po:computer-use:response',
          hostGeneration: 'g',
          ok: true,
          result: { grantId: `grant-${String(message.sessionId)}`, expiresAt: Date.now() + 60_000 },
        });
      callback?.(null);
    });
    return true;
  }
}

const native = new Headers({ 'x-po-desktop': 'a'.repeat(64) });

async function run(payload: Record<string, unknown>, sessionId: string) {
  importStop.mockClear();
  const peer = new DesktopPeer();
  const binding = (await createComputerUseBinding(peer as never))!;
  try {
    binding.claimSession?.(sessionId, native);
    await binding.request({ sessionId, cwd: '/f' }, { operation: 'activate', payload });
    await binding.request({ sessionId, cwd: '/f' }, { operation: 'stop', payload: { grantId: `grant-${sessionId}` } });
    return importStop.mock.calls[0]!;
  } finally {
    binding.close?.();
  }
}

describe('computer-use binding trace consent', () => {
  it('passes consent recorded at activation to the recording import', async () => {
    expect((await run({ traceConsent: true }, 's1'))[3]).toEqual({ trace: true });
  });
  it('defaults to no trace when consent is absent or not exactly true', async () => {
    expect((await run({}, 's2'))[3]).toEqual({ trace: false });
    expect((await run({ traceConsent: 'true' }, 's3'))[3]).toEqual({ trace: false });
  });
});
