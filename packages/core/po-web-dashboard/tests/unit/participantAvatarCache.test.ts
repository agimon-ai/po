import { afterEach, describe, expect, it, vi } from 'vitest';

import { cacheParticipantAvatar } from '../../src/web/lib/participantAvatarCache';

afterEach(() => {
  vi.restoreAllMocks();
});

// The cache lives for the page, so every test uses its own session ids.
describe('cacheParticipantAvatar', () => {
  it('shares one in-flight load between rows showing the same person', async () => {
    let resolve!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>((done) => (resolve = done)));
    const first = cacheParticipantAvatar('shared', 'u-1', load);
    const second = cacheParticipantAvatar('shared', 'u-1', load);
    resolve('picture');
    await expect(Promise.all([first, second])).resolves.toEqual(['picture', 'picture']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps a picture for five minutes and a missing one for thirty seconds', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const present = vi.fn(async () => 'picture');
    const missing = vi.fn(async () => null);
    await cacheParticipantAvatar('ttl', 'present', present);
    await cacheParticipantAvatar('ttl', 'missing', missing);

    now.mockReturnValue(29_999);
    await cacheParticipantAvatar('ttl', 'missing', missing);
    expect(missing).toHaveBeenCalledTimes(1);
    now.mockReturnValue(30_000);
    await cacheParticipantAvatar('ttl', 'missing', missing);
    expect(missing).toHaveBeenCalledTimes(2);

    now.mockReturnValue(299_999);
    await cacheParticipantAvatar('ttl', 'present', present);
    expect(present).toHaveBeenCalledTimes(1);
    now.mockReturnValue(300_000);
    await cacheParticipantAvatar('ttl', 'present', present);
    expect(present).toHaveBeenCalledTimes(2);
  });

  it('forgets a failed load so the next row retries at once', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('(403)')).mockResolvedValueOnce('picture');
    await expect(cacheParticipantAvatar('retry', 'u-1', load)).rejects.toThrow('(403)');
    await expect(cacheParticipantAvatar('retry', 'u-1', load)).resolves.toBe('picture');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps sessions and people apart', async () => {
    const load = vi.fn(async () => 'picture');
    await cacheParticipantAvatar('apart-a', 'u-1', load);
    await cacheParticipantAvatar('apart-b', 'u-1', load);
    await cacheParticipantAvatar('apart-a', 'u-2', load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('drops the oldest pictures past 8 MB, before the count is reached', async () => {
    vi.resetModules();
    const { cacheParticipantAvatar: cache } = await import('../../src/web/lib/participantAvatarCache');
    const load = vi.fn(async () => 'x'.repeat(1024 * 1024));
    for (let index = 0; index < 9; index += 1) await cache(`bytes-${index}`, 'u', load);
    expect(load).toHaveBeenCalledTimes(9);
    await cache('bytes-1', 'u', load);
    await cache('bytes-8', 'u', load);
    expect(load).toHaveBeenCalledTimes(9);
    await cache('bytes-0', 'u', load);
    expect(load).toHaveBeenCalledTimes(10);
  });

  it('drops the oldest completed picture past 128, never one still loading', async () => {
    // A fresh module, so the bound is counted from empty.
    vi.resetModules();
    const { cacheParticipantAvatar: cache } = await import('../../src/web/lib/participantAvatarCache');
    const pending = cache('bound-pending', 'u', () => new Promise<string>(() => {}));
    const load = vi.fn(async () => 'picture');
    for (let index = 0; index <= 128; index += 1) await cache(`bound-${index}`, 'u', load);
    expect(load).toHaveBeenCalledTimes(129);

    await cache('bound-128', 'u', load);
    expect(load).toHaveBeenCalledTimes(129);
    expect(cache('bound-pending', 'u', load)).toBe(pending);
    expect(load).toHaveBeenCalledTimes(129);
    await cache('bound-0', 'u', load);
    expect(load).toHaveBeenCalledTimes(130);
  });
});
