import { describe, it, expect, vi } from 'vitest';

import { BrowserProcessRegistry } from '../../src/services/BrowserProcessRegistry';
const browser = { profileName: 'work', userDataDir: '/profiles/work', mode: 'extension' } as const;
const input = { ...browser, browserId: 'one', pid: 123, serverPid: 456 };
const resource = { tool: 'browse-tool', resourceKey: 'browser:one' };
const lease = { leaseId: 'l1', generation: 2 };

describe('BrowserProcessRegistry', () => {
  it('sends only profile metadata and fences release by local ownership and pid', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(lease)
      .mockResolvedValueOnce({ browser: { ...browser, pid: 123, leaseId: 'l1' } })
      .mockResolvedValue({ released: true });
    const registry = new BrowserProcessRegistry({ request });
    const launch = { ...input, args: ['#t=SECRET'], command: 'chrome' };
    await registry.registerBrowserProcess(launch);
    expect(request).toHaveBeenCalledWith('process/register', {
      ...resource,
      browser,
      pid: 123,
      leaseToken: expect.any(String),
      idempotencyKey: expect.any(String),
    });
    const { leaseToken, idempotencyKey } = request.mock.calls[0]![1];
    expect(leaseToken).not.toBe(idempotencyKey);
    expect(await registry.findBrowserProcess('one')).toMatchObject({
      pid: 123,
      metadata: { ...browser, serverPid: 456 },
    });
    await registry.releaseBrowserProcess('one', { pid: 999 });
    expect(request).toHaveBeenCalledTimes(2);
    await registry.releaseBrowserProcess('one', { pid: 123 });
    await registry.releaseBrowserProcess('one');
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith('process/release', {
      ...resource,
      ...lease,
      leaseToken,
      idempotencyKey: expect.any(String),
    });
  });
  it('recovers a verified profile without taking release or kill authority', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ browser: { ...browser, pid: 123, leaseId: 'l2' } })
      .mockResolvedValue({ browser: null });
    const registry = new BrowserProcessRegistry({ request });
    expect(await registry.findBrowserProcess('one')).toEqual({
      pid: 123,
      metadata: { ...browser, browserId: 'one', serverPid: undefined },
    });
    await registry.releaseBrowserProcess('one');
    expect(request).toHaveBeenCalledExactlyOnceWith('browser/lookup', resource);
    expect(await registry.findBrowserProcess('one')).toBeUndefined();
  });
  it('propagates registration failure without inventing a lease', async () => {
    const request = vi.fn().mockRejectedValue(new Error('unavailable'));
    const registry = new BrowserProcessRegistry({ request });
    await expect(registry.registerBrowserProcess(input)).rejects.toThrow('unavailable');
    await registry.releaseBrowserProcess('one');
    expect(request).toHaveBeenCalledOnce();
  });
});
