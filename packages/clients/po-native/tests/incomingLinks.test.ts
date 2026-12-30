import { describe, expect, it, vi } from 'vitest';

import {
  classifyIncomingLink,
  createInitialUrlGuard,
  startIncomingLinks,
  type IncomingLinkSource,
} from '../src/app/incomingLinks';
import { sessionActivityURL } from '../src/services/sessionTap';

function fakeSource(initial: Promise<string | null | undefined> = Promise.resolve(null)) {
  let listener: ((event: { url: string }) => void) | undefined;
  const remove = vi.fn();
  const source: IncomingLinkSource = {
    getInitialURL: vi.fn(() => initial),
    addEventListener: vi.fn((_type, next) => {
      listener = next;
      return { remove };
    }),
  };
  return {
    source,
    remove,
    emit(url: string) {
      listener?.({ url });
    },
  };
}

describe('incoming link routing', () => {
  it('classifies pairing, invitation, and trusted session activity links', () => {
    const hasHost = (id: string) => id === 'host-a';
    expect(classifyIncomingLink('po://pair?link=abc', { sharedAccessEnabled: false, hasHost })).toEqual({
      kind: 'pairing',
      url: 'po://pair?link=abc',
    });
    expect(classifyIncomingLink('https://po.example/pair#token', { sharedAccessEnabled: false, hasHost })).toEqual({
      kind: 'pairing',
      url: 'https://po.example/pair#token',
    });
    expect(classifyIncomingLink('po://invitation?token=1', { sharedAccessEnabled: false, hasHost })).toBeUndefined();
    expect(classifyIncomingLink('po://invitation?token=1', { sharedAccessEnabled: true, hasHost })).toEqual({
      kind: 'invitation',
      url: 'po://invitation?token=1',
    });
    const sessionUrl = sessionActivityURL({ hostRef: 'host-a', sessionId: 'sess-1' });
    expect(classifyIncomingLink(sessionUrl, { sharedAccessEnabled: false, hasHost })).toEqual({
      kind: 'session',
      target: { hostRef: 'host-a', sessionId: 'sess-1' },
    });
    const untrustedUrl = sessionActivityURL({ hostRef: 'unknown', sessionId: 'sess-1' });
    expect(classifyIncomingLink(untrustedUrl, { sharedAccessEnabled: false, hasHost })).toBeUndefined();
    expect(classifyIncomingLink('https://example.com/other', { sharedAccessEnabled: true, hasHost })).toBeUndefined();
    expect(classifyIncomingLink(null, { sharedAccessEnabled: true, hasHost })).toBeUndefined();
  });

  it('never checks a host for a link that carries a credential, or opens one that only looks like a session', () => {
    const hasHost = vi.fn(() => true);
    for (const url of [
      'po://pair?link=abc&hostRef=host-a&sessionId=s1',
      'https://po.example/pair#hostRef=host-a&sessionId=s1',
    ])
      expect(classifyIncomingLink(url, { sharedAccessEnabled: true, hasHost })).toEqual({ kind: 'pairing', url });
    const invitation = 'po://invitation?hostRef=host-a&sessionId=s1';
    expect(classifyIncomingLink(invitation, { sharedAccessEnabled: true, hasHost })).toEqual({
      kind: 'invitation',
      url: invitation,
    });
    expect(classifyIncomingLink(invitation, { sharedAccessEnabled: false, hasHost })).toBeUndefined();
    for (const url of [
      'https://po.example/session/host-a%2Fs1',
      'po://user@session-activity?hostRef=host-a&sessionId=s1',
    ])
      expect(classifyIncomingLink(url, { sharedAccessEnabled: true, hasHost }), url).toBeUndefined();
    expect(hasHost).not.toHaveBeenCalled();
  });

  it('keeps the session activity URL and its tap byte identical', () => {
    const target = { hostRef: 'host-a', sessionId: 'session:with / unicode 雪' };
    const url = 'po://session-activity?hostRef=host-a&sessionId=session%3Awith%20%2F%20unicode%20%E9%9B%AA';
    expect(sessionActivityURL({ ...target, refKind: 'question', refId: 'q1' })).toBe(url);
    expect(classifyIncomingLink(url, { sharedAccessEnabled: false, hasHost: (id) => id === 'host-a' })).toEqual({
      kind: 'session',
      target,
    });
  });

  it('registers one listener and consumes the initial URL only once across remounts', async () => {
    const guard = createInitialUrlGuard();
    const first = fakeSource(Promise.resolve('po://pair?link=initial'));
    const dispatch = vi.fn();

    const sub1 = startIncomingLinks({ source: first.source, guard, dispatch });
    await Promise.resolve();
    await Promise.resolve();
    expect(first.source.addEventListener).toHaveBeenCalledOnce();
    expect(first.source.getInitialURL).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('po://pair?link=initial');

    sub1.stop();
    expect(first.remove).toHaveBeenCalledOnce();

    // Remounting with the same guard must not replay the stale launch URL.
    const second = fakeSource(Promise.resolve('po://pair?link=initial'));
    const sub2 = startIncomingLinks({ source: second.source, guard, dispatch });
    await Promise.resolve();
    await Promise.resolve();
    expect(second.source.getInitialURL).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();

    // Live URL events still dispatch even when they carry the same URL.
    second.emit('po://pair?link=initial');
    expect(dispatch).toHaveBeenCalledTimes(2);
    sub2.stop();
  });

  it('ignores a stale initial URL that resolves after a live URL event', async () => {
    let resolveInitial!: (url: string | null) => void;
    const initial = new Promise<string | null>((resolve) => {
      resolveInitial = resolve;
    });
    const fake = fakeSource(initial);
    const guard = createInitialUrlGuard();
    const dispatch = vi.fn();

    const sub = startIncomingLinks({ source: fake.source, guard, dispatch });
    fake.emit('po://pair?link=live');
    resolveInitial('po://pair?link=stale');
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatch).toHaveBeenCalledExactlyOnceWith('po://pair?link=live');
    expect(guard.consumed).toBe(true);
    sub.stop();
  });

  it('ignores an initial URL that resolves after stop without consuming it', async () => {
    let resolveInitial!: (url: string | null) => void;
    const initial = new Promise<string | null>((resolve) => {
      resolveInitial = resolve;
    });
    const fake = fakeSource(initial);
    const guard = createInitialUrlGuard();
    const dispatch = vi.fn();

    const sub = startIncomingLinks({ source: fake.source, guard, dispatch });
    sub.stop();
    resolveInitial('po://pair?link=late');
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatch).not.toHaveBeenCalled();
    expect(guard.consumed).toBe(false);
  });

  it('reports getInitialURL errors without consuming the guard so a later ready cycle can retry', async () => {
    const error = new Error('bridge unavailable');
    const onInitialUrlError = vi.fn();
    const guard = createInitialUrlGuard();
    const dispatch = vi.fn();

    const first = fakeSource(Promise.reject(error));
    const sub1 = startIncomingLinks({ source: first.source, guard, dispatch, onInitialUrlError });
    await Promise.resolve();
    await Promise.resolve();
    expect(onInitialUrlError).toHaveBeenCalledExactlyOnceWith(error);
    expect(guard.consumed).toBe(false);
    sub1.stop();

    const second = fakeSource(Promise.resolve('po://pair?link=recovered'));
    const sub2 = startIncomingLinks({ source: second.source, guard, dispatch, onInitialUrlError });
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('po://pair?link=recovered');
    expect(guard.consumed).toBe(true);
    sub2.stop();
  });
});
