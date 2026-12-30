import type { CaptureStatusEvent, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/native', async () => await import('@agimon-ai/po-core/web'));
const bridge = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorBrowserBridge', () => ({
  startAuthorBrowserBridge: () => bridge.stop,
}));

import { createAuthorCapturePacket } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapturePacket';
import {
  failNativeAuthorRequest,
  nativeAuthorRequests,
  recordNativeAuthorRequest,
  startNativeAuthorRequests,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeRequests.native';
import type { AuthorRegionDraft } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import startLifecycle from '../../src/extensions/workspaces/sessions/(frontend)/lifecycle/start.native';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop());
  nativeAuthorRequests.reset();
});
function mount(sessionId = 'one') {
  let listener!: (event: CaptureStatusEvent) => void;
  const unsubscribe = vi.fn();
  const stop = startNativeAuthorRequests({
    mount: { scope: 'session', sessionId },
    onCaptureStatus: (callback: typeof listener) => {
      listener = callback;
      return unsubscribe;
    },
  } as unknown as WebPluginRuntime);
  cleanups.push(stop);
  return {
    emit: (captureId: string, status: CaptureStatusEvent['status'], target = sessionId, error?: string) =>
      listener({ sessionId: target, captureId, status, error }),
    stop,
    unsubscribe,
  };
}
function capture(id: string, comment = 'Change this') {
  const regions: AuthorRegionDraft[] = [
    {
      id: 'note',
      documentPath: 'notes.txt',
      revision: 0,
      comment,
      createdAt: 10,
      anchor: { kind: 'text-range', startOffset: 0, endOffset: 4, startLine: 1, endLine: 1 },
      viewport: { width: 100, height: 100 },
    },
  ];
  const packet = createAuthorCapturePacket(id, 10, { path: 'notes.txt', kind: 'text', version: 0 }, regions);
  return { packet, regions };
}
function record(id: string, sessionId = 'one', comment?: string) {
  const { packet, regions } = capture(id, comment);
  recordNativeAuthorRequest(sessionId, packet, regions);
}
const history = (sessionId = 'one') => nativeAuthorRequests.select(nativeAuthorRequests.store.state, sessionId);

describe('native Author request history', () => {
  it('starts both lifecycle services and cleans up the listener even when bridge cleanup fails', async () => {
    const unsubscribe = vi.fn();
    const stop = startLifecycle({
      mount: { scope: 'session', sessionId: 'one' },
      onCaptureStatus: () => unsubscribe,
    } as unknown as WebPluginRuntime);
    record('capture');
    bridge.stop.mockImplementationOnce(() => {
      throw new Error('Bridge cleanup failed');
    });
    expect(() => (stop as () => void)()).toThrow('Bridge cleanup failed');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(() => record('after')).toThrow('mounted session');
  });

  it('accepts a valid packet regardless of JSON object key order', () => {
    mount();
    const { packet, regions } = capture('capture');
    const reordered = { ...packet, document: { revision: 0, kind: packet.document.kind, path: 'notes.txt' } };
    recordNativeAuthorRequest('one', reordered, regions);
    expect(history()).toHaveLength(1);
  });
  it('records detached submitted JSON before execution and folds queued, working, complete in place', () => {
    const runtime = mount();
    const { packet, regions } = capture('capture');
    const subscriber = vi.fn();
    const unsubscribe = nativeAuthorRequests.store.subscribe(subscriber);
    recordNativeAuthorRequest('one', packet, regions);
    packet.regions[0]!.comment = 'mutated';
    regions[0]!.comment = 'also mutated';
    expect(history()[0]).toMatchObject({
      status: 'REQUESTED',
      captureId: 'capture',
      regions: [{ comment: 'Change this' }],
    });
    const queued = history();
    runtime.emit('capture', 'queued');
    expect(history()).toBe(queued);
    runtime.emit('capture', 'working');
    expect(history()[0]).toMatchObject({ status: 'CHANGING', currentOperation: 'Agent is working on this request' });
    runtime.emit('capture', 'queued');
    expect(history()[0]!.status).toBe('CHANGING');
    runtime.emit('capture', 'completed');
    expect(history()[0]).toMatchObject({ status: 'COMPLETE', pendingRegions: [] });
    expect(history()[0]!.currentOperation).toBeUndefined();
    expect(subscriber).toHaveBeenCalled();
    unsubscribe.unsubscribe();
  });

  it.each(['completed', 'error', 'untracked'] as const)('never regresses terminal %s', (status) => {
    const runtime = mount();
    record('capture');
    runtime.emit('capture', status, 'one', 'Execution failed');
    const settled = history();
    expect(settled[0]!.status).toBe({ completed: 'COMPLETE', error: 'FAILED', untracked: 'UNTRACKED' }[status]);
    if (status === 'error') expect(settled[0]!.error).toBe('Execution failed');
    for (const later of ['queued', 'working', 'completed', 'error', 'untracked'] as const)
      runtime.emit('capture', later);
    failNativeAuthorRequest('one', 'capture', new Error('late failure'));
    expect(history()).toBe(settled);
  });

  it('fails a rejected submission and keeps its regions', () => {
    mount();
    record('capture');
    failNativeAuthorRequest('one', 'capture', new Error('Submit rejected'));
    expect(history()[0]).toMatchObject({
      status: 'FAILED',
      error: 'Submit rejected',
      pendingRegions: [{ id: 'note' }],
    });
  });

  it('binds events to the runtime mount, ignores unknown captures, and stops listening on cleanup', () => {
    const first = mount();
    mount('two');
    record('same');
    record('same', 'two');
    first.emit('same', 'completed', 'two');
    first.emit('unknown', 'error');
    expect(history('two')[0]!.status).toBe('REQUESTED');
    expect(history()[0]!.status).toBe('REQUESTED');
    first.stop();
    first.emit('same', 'completed');
    expect(history()[0]!.status).toBe('REQUESTED');
    expect(first.unsubscribe).toHaveBeenCalled();
    expect(() => record('unmounted')).toThrow('mounted session');
    expect(() => startNativeAuthorRequests({ mount: { scope: 'host' } } as WebPluginRuntime)).toThrow('session mount');
  });

  it('rejects stale or mismatched capture regions and duplicate IDs without losing history', () => {
    mount();
    record('first');
    const before = history();
    const { packet, regions } = capture('second');
    regions[0]!.revision = 1;
    expect(() => recordNativeAuthorRequest('one', packet, regions)).toThrow('stale');
    expect(() => record('first')).toThrow('already recorded');
    expect(history()).toBe(before);
  });

  it('rejects a foreign session artifact', () => {
    mount();
    const { packet, regions } = capture('foreign');
    packet.document.imageArtifact = { sessionId: 'two' } as NonNullable<typeof packet.document.imageArtifact>;
    expect(() => recordNativeAuthorRequest('one', packet, regions)).toThrow('another session');
    expect(history()).toEqual([]);
  });

  it('caps records at 100, never evicts active requests, and backpressures atomically', () => {
    const runtime = mount();
    for (let i = 0; i < 100; i++) record(String(i));
    const before = history();
    expect(() => record('overflow')).toThrow('history is full');
    expect(history()).toBe(before);
    runtime.emit('50', 'completed');
    record('next');
    expect(history()).toHaveLength(100);
    expect(history().some((item) => item.captureId === '50')).toBe(false);
    expect(history()[0]!.captureId).toBe('0');
  });

  it('caps UTF-8 JSON bytes while retaining active records and settling errors safely', () => {
    const runtime = mount();
    record('active');
    for (let i = 0; i < 100; i++) {
      record(String(i), 'one', '\u0000'.repeat(2000));
      runtime.emit(String(i), 'completed');
    }
    expect(history().length).toBeLessThan(100);
    expect(history()[0]!.captureId).toBe('active');
    runtime.emit('active', 'error', 'one', '\u0000'.repeat(10000));
    expect(history()[0]!.status).toBe('FAILED');
    expect(new TextEncoder().encode(JSON.stringify(history())).byteLength).toBeLessThanOrEqual(512 * 1024);
  }, 15_000);

  it('backpressures the byte cap with only active records without data loss', () => {
    mount();
    let count = 0;
    for (; count < 100; count++) {
      try {
        record(String(count), 'one', '界'.repeat(650));
      } catch {
        break;
      }
    }
    expect(count).toBeLessThan(100);
    const before = history();
    expect(() => record('overflow', 'one', '界'.repeat(650))).toThrow('history is full');
    expect(history()).toBe(before);
    expect(new TextEncoder().encode(JSON.stringify(history())).byteLength).toBeLessThanOrEqual(512 * 1024);
  });
});
