/**
 * ExtensionSessionRegistry Tests
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_EXTENSION_SESSION_BYTES,
  DEFAULT_MAX_EXTENSION_SESSIONS,
  DEFAULT_STALE_SESSION_THRESHOLD_MS,
  ExtensionSessionRegistry,
} from '../../src/services/ExtensionSessionRegistry';

describe('ExtensionSessionRegistry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses plan-aligned default bounds', () => {
    expect(DEFAULT_MAX_EXTENSION_SESSIONS).toBe(100);
    expect(DEFAULT_MAX_EXTENSION_SESSION_BYTES).toBe(4 * 1024 * 1024);
    expect(DEFAULT_STALE_SESSION_THRESHOLD_MS).toBe(60_000);
  });

  it('expires stale HTTP sessions automatically across reads and mutations', () => {
    const registry = new ExtensionSessionRegistry({ staleThresholdMs: 1_000 });
    const session = registry.register({ browserId: 'browser-1', url: 'https://example.com' });

    vi.advanceTimersByTime(1_001);

    expect(registry.getSession(session.id)).toBeUndefined();
    expect(registry.getSessionByBrowserId('browser-1')).toBeUndefined();
    expect(registry.listSessions()).toEqual([]);
    expect(registry.heartbeat({ sessionId: session.id, url: 'https://example.com/after' })).toBeUndefined();
    expect(registry.requestHandoff({ sessionId: session.id, reason: 'late' })).toBeUndefined();
  });

  it('keeps sessions alive when heartbeats arrive before expiry', () => {
    const registry = new ExtensionSessionRegistry({ staleThresholdMs: 1_000 });
    const session = registry.register({ browserId: 'browser-1' });

    vi.advanceTimersByTime(600);
    expect(registry.heartbeat({ sessionId: session.id, url: 'https://example.com/2' })).toBeDefined();

    vi.advanceTimersByTime(600);
    expect(registry.getSession(session.id)?.currentUrl).toBe('https://example.com/2');

    vi.advanceTimersByTime(401);
    expect(registry.getSession(session.id)).toBeUndefined();
  });

  it('expires stale sessions before enforcing maxSessions on register', () => {
    const registry = new ExtensionSessionRegistry({ maxSessions: 2, staleThresholdMs: 1_000 });
    registry.register({ browserId: 'browser-1' });
    vi.advanceTimersByTime(500);
    registry.register({ browserId: 'browser-2' });

    expect(() => registry.register({ browserId: 'browser-3' })).toThrow(/full/i);

    vi.advanceTimersByTime(501);
    const third = registry.register({ browserId: 'browser-3' });
    expect(registry.getSession(third.id)).toBeDefined();
    expect(registry.getSessionByBrowserId('browser-1')).toBeUndefined();
    expect(registry.getSessionByBrowserId('browser-2')).toBeDefined();
  });

  it('rejects registrations exceeding maxBytes without dropping existing sessions', () => {
    const registry = new ExtensionSessionRegistry({ maxSessions: 10, maxBytes: 1_000 });
    const existing = registry.register({ browserId: 'browser-1', metadata: { note: 'a'.repeat(100) } });

    expect(() => registry.register({ browserId: 'browser-2', metadata: { note: 'b'.repeat(900) } })).toThrow(
      /byte limit|maximum size/i,
    );
    expect(registry.getSession(existing.id)).toBeDefined();

    expect(() => registry.register({ browserId: 'browser-1', metadata: { note: 'c'.repeat(1_200) } })).toThrow(
      /maximum size/i,
    );
    expect(registry.getSession(existing.id)?.metadata).toEqual({ note: 'a'.repeat(100) });
  });

  it('rejects heartbeat, handoff, and setActiveSpec updates that exceed maxBytes without mutating state', () => {
    const registry = new ExtensionSessionRegistry({ maxBytes: 600 });
    const session = registry.register({ browserId: 'browser-1', url: 'https://example.com' });

    expect(() => registry.heartbeat({ sessionId: session.id, state: { blob: 'x'.repeat(700) } })).toThrow(
      /byte limit/i,
    );
    expect(registry.getSession(session.id)?.metadata).toBeUndefined();

    expect(() =>
      registry.requestHandoff({
        sessionId: session.id,
        reason: 'too big',
        pageState: { url: 'https://example.com/big', snapshot: 's'.repeat(700) },
      }),
    ).toThrow(/byte limit/i);
    expect(registry.getSession(session.id)?.handoffRequested).toBe(false);

    expect(() => registry.setActiveSpec(session.id, `/${'p'.repeat(700)}.spec.ts`)).toThrow(/byte limit/i);
    expect(registry.getSession(session.id)?.activeSpecPath).toBeUndefined();
  });

  it('reclaims byte budget when sessions are removed or cleaned up', () => {
    const registry = new ExtensionSessionRegistry({ maxBytes: 900, staleThresholdMs: 1_000 });
    const first = registry.register({ browserId: 'browser-1', metadata: { payload: 'x'.repeat(300) } });

    expect(() => registry.register({ browserId: 'browser-2', metadata: { payload: 'y'.repeat(300) } })).toThrow(
      /byte limit/i,
    );

    expect(registry.removeSession(first.id)).toBe(true);
    const second = registry.register({ browserId: 'browser-2', metadata: { payload: 'y'.repeat(300) } });
    expect(registry.getSession(second.id)).toBeDefined();

    vi.advanceTimersByTime(1_001);
    expect(registry.cleanupStaleSessions()).toBe(1);
    const third = registry.register({ browserId: 'browser-3', metadata: { payload: 'z'.repeat(300) } });
    expect(registry.getSession(third.id)).toBeDefined();
  });

  it('handles unserializable metadata without crashing during byte estimation', () => {
    const registry = new ExtensionSessionRegistry({ maxBytes: 4_096 });
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    const session = registry.register({ browserId: 'browser-1', metadata: circular });
    expect(registry.getSession(session.id)).toBeDefined();
  });
});
