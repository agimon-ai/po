import { describe, expect, it, vi } from 'vitest';

import { acquireBrowserMic } from '../src/extensions/workspaces/sessions/(frontend)/_lib/browserMicArbiter';

const owners = ['daily', 'live', 'manual'] as const;

describe.each(owners)('%s browser microphone lease', (owner) => {
  it('excludes every recorder until explicit retirement and fences stale cleanup', async () => {
    const lease = acquireBrowserMic(owner);
    const stop = vi.fn();
    const stream = await lease.open(async () => ({ getTracks: () => [{ stop }] }));
    expect(stop).not.toHaveBeenCalled();
    for (const contender of owners) expect(() => acquireBrowserMic(contender)).toThrow(/already in use/);
    stream.getTracks().forEach((track) => track.stop());
    await lease.release();
    const next = acquireBrowserMic('manual');
    await lease.release();
    await expect(lease.open(async () => stream)).rejects.toMatchObject({ name: 'AbortError' });
    expect(() => acquireBrowserMic('live')).toThrow(/already in use/);
    await next.release();
  });

  it('joins a late grant and stops all tracks before retirement', async () => {
    const lease = acquireBrowserMic(owner);
    const stops = [vi.fn(), vi.fn()];
    const stream = { getTracks: () => stops.map((stop) => ({ stop })) };
    let grant!: () => void;
    const opening = lease.open(
      () =>
        new Promise<typeof stream>((resolve) => {
          grant = () => resolve(stream);
        }),
    );
    await expect(lease.open(async () => stream)).rejects.toThrow(/pending/);
    const retiring = lease.release();
    expect(lease.release()).toBe(retiring);
    await Promise.resolve();
    expect(() => acquireBrowserMic('daily')).toThrow(/already in use/);
    grant();
    await retiring;
    for (const stop of stops) expect(stop).toHaveBeenCalledOnce();
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    await acquireBrowserMic('live').release();
  });

  it('rejects pre-aborted requests and discards grants after cancellation', async () => {
    const controller = new AbortController();
    const lease = acquireBrowserMic(owner);
    const stop = vi.fn();
    const grant = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
    const opening = lease.open(grant, controller.signal);
    controller.abort();
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    expect(stop).toHaveBeenCalledOnce();
    await expect(lease.open(grant, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(grant).toHaveBeenCalledOnce();
    await lease.release();
    expect(() => acquireBrowserMic(owner, controller.signal)).toThrow();
  });
});
