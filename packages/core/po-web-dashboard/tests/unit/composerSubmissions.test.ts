import { describe, expect, it, vi } from 'vitest';

import {
  bindComposerSubmitActor,
  captureComposerSubmit,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  onComposerSubmitted,
  publishComposerSubmission,
} from '../../src/web/lib/composerSubmissions';

describe('composer submission publisher', () => {
  it('accepts once on the original binding and ignores a replacement with the same actor ID', () => {
    const input = {
      sessionId: 's',
      actorId: 'sender',
      clientRequestId: 'id',
      submissionKind: 'ordinary_submit',
    } as const;
    const stop = vi.fn();
    const before = vi.fn(() => stop);
    const unsubscribe = onBeforeComposerSubmit(before);
    const original = bindComposerSubmitActor('s', 'sender');
    const binding = composerSubmitBinding('s');
    const late = captureComposerSubmit(input);
    const current = bindComposerSubmitActor('s', 'sender');
    try {
      original();
      expect(composerSubmitBinding('s')).not.toBe(binding);
      late();
      expect(stop).not.toHaveBeenCalled();
      const admit = captureComposerSubmit({ ...input, clientRequestId: 'next' });
      admit();
      admit();
      expect(stop).toHaveBeenCalledOnce();
      for (const submissionKind of ['command', 'explicit_queue', 'room_arbitration', 'outbox'] as const)
        captureComposerSubmit({ ...input, submissionKind })();
      expect(before).toHaveBeenCalledTimes(2);
      const released = captureComposerSubmit({ ...input, clientRequestId: 'released' });
      unsubscribe();
      released();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      current();
    }
  });
  it('publishes an immutable context snapshot once and releases listeners', () => {
    const listener = vi.fn();
    const release = onComposerSubmitted(listener);
    const item = {
      kind: 'author-capture',
      source: 'author',
      id: 'capture-1',
      label: 'region',
      content: '{"version":1}',
    };
    publishComposerSubmission({
      sessionId: 's1',
      message: 'rewrite this',
      delivery: 'submit',
      submittedAt: 10,
      contextItems: [item],
    });
    item.content = 'changed';

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]![0]).toMatchObject({
      sessionId: 's1',
      message: 'rewrite this',
      delivery: 'submit',
      contextItems: [{ content: '{"version":1}' }],
    });
    release();
    publishComposerSubmission({
      sessionId: 's1',
      message: 'again',
      delivery: 'queue',
      submittedAt: 11,
      contextItems: [],
    });
    expect(listener).toHaveBeenCalledOnce();
  });

  it('isolates plugin observer failures after delivery', () => {
    const afterFailure = vi.fn();
    const releaseFailure = onComposerSubmitted(() => {
      throw new Error('history full');
    });
    const releaseAfter = onComposerSubmitted(afterFailure);

    expect(() =>
      publishComposerSubmission({
        sessionId: 's1',
        message: 'delivered',
        delivery: 'submit',
        submittedAt: 12,
        contextItems: [],
      }),
    ).not.toThrow();
    expect(afterFailure).toHaveBeenCalledOnce();
    releaseFailure();
    releaseAfter();
  });
});
